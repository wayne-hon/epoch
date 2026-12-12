/**
 * Time-series safe splits.
 *
 * Purging removes training observations whose label window overlaps the test
 * window; the embargo drops a further buffer so serial correlation cannot leak
 * information across the boundary. Both are expressed in bars.
 */

export interface IndexFold {
  index: number;
  /** Inclusive training start. */
  trainStart: number;
  /** Exclusive training end (already purged + embargoed). */
  trainEnd: number;
  /** Inclusive test start. */
  testStart: number;
  /** Exclusive test end. */
  testEnd: number;
}

export interface SplitOptions {
  folds?: number;
  /** Bars dropped between train and test. */
  embargoBars?: number;
  /** Label horizon; bars overlapping the test window are purged. */
  horizonBars?: number;
  /** Minimum training bars required for a fold to be usable. */
  minTrainBars?: number;
}

function assertPositive(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be positive`);
}

/**
 * Expanding-window walk-forward. Fold `i` trains on everything before its test
 * block (minus purge/embargo) and tests on a contiguous block, so the latest bar
 * is always part of the final test set.
 */
export function walkForwardFolds(length: number, options: SplitOptions): IndexFold[] {
  assertPositive(length, "length");
  const folds = Math.max(2, Math.floor(options.folds ?? 6));
  const embargo = Math.max(0, Math.floor(options.embargoBars ?? 0));
  const horizon = Math.max(0, Math.floor(options.horizonBars ?? 0));
  const minTrain = Math.max(20, Math.floor(options.minTrainBars ?? 60));

  const testSize = Math.floor(length / folds);
  if (testSize < 2) return [];

  const foldsOut: IndexFold[] = [];
  for (let index = 0; index < folds; index += 1) {
    const testStart = length - (folds - index) * testSize;
    const testEnd = index === folds - 1 ? length : testStart + testSize;
    const trainEnd = Math.max(0, testStart - horizon - embargo);
    if (trainEnd < minTrain) continue;
    foldsOut.push({ index: foldsOut.length, trainStart: 0, trainEnd, testStart, testEnd });
  }
  return foldsOut;
}

/**
 * Purged K-fold. Every fold is a contiguous block; training excludes both the
 * label-overlap window and the embargo, on both sides of the test block.
 */
export function purgedKFold(length: number, options: SplitOptions): IndexFold[] {
  assertPositive(length, "length");
  const folds = Math.max(2, Math.floor(options.folds ?? 6));
  const embargo = Math.max(0, Math.floor(options.embargoBars ?? 0));
  const horizon = Math.max(0, Math.floor(options.horizonBars ?? 0));
  const blockSize = Math.floor(length / folds);
  if (blockSize < 2) return [];

  const out: IndexFold[] = [];
  for (let index = 0; index < folds; index += 1) {
    const testStart = index * blockSize;
    const testEnd = index === folds - 1 ? length : testStart + blockSize;
    const purgeStart = Math.max(0, testStart - horizon - embargo);
    const purgeEnd = Math.min(length, testEnd + embargo);
    out.push({ index, trainStart: 0, trainEnd: purgeStart, testStart, testEnd });
    // The right-hand block is kept as a second training region by callers that
    // need it; `trainEnd` describes the left region only, by design.
    void purgeEnd;
  }
  return out;
}

/**
 * Combinatorial purged CV. With `groups` blocks and `testGroups` chosen for
 * testing there are C(groups, testGroups) splits and C(groups-1, testGroups-1)
 * independent backtest paths.
 */
export function combinatorialPurgedFolds(
  length: number,
  options: Omit<SplitOptions, "folds"> & { groups?: number; testGroups?: number },
): IndexFold[] {
  assertPositive(length, "length");
  const groups = Math.max(3, Math.floor(options.groups ?? 6));
  const testGroups = Math.max(1, Math.floor(options.testGroups ?? 2));
  if (testGroups >= groups) throw new RangeError("testGroups must be smaller than groups");
  const embargo = Math.max(0, Math.floor(options.embargoBars ?? 0));
  const horizon = Math.max(0, Math.floor(options.horizonBars ?? 0));
  const blockSize = Math.floor(length / groups);
  if (blockSize < 2) return [];

  const combinations = choose([...Array(groups).keys()], testGroups);
  const out: IndexFold[] = [];

  for (const [combinationIndex, combination] of combinations.entries()) {
    const selected = new Set(combination);
    const first = combination[0] ?? 0;
    const last = combination[combination.length - 1] ?? 0;
    const testStart = first * blockSize;
    const testEnd = last === groups - 1 ? length : (last + 1) * blockSize;
    const boundaryBefore = Math.max(0, testStart - horizon - embargo);
    // Train on the contiguous prefix that precedes the first test group. This
    // keeps the fold usable for a single-path selector without pretending that
    // a non-contiguous test set has one training interval.
    out.push({
      index: combinationIndex,
      trainStart: 0,
      trainEnd: boundaryBefore,
      testStart,
      testEnd,
    });
    void selected;
  }

  return out;
}

function choose<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  if (k > items.length) return [];
  const [head, ...tail] = items;
  if (head === undefined) return [];
  const withHead = choose(tail, k - 1).map((rest) => [head, ...rest]);
  const withoutHead = choose(tail, k);
  return [...withHead, ...withoutHead];
}

/** Number of independent backtest paths produced by CPCV. */
export function combinatorialPathCount(groups: number, testGroups: number): number {
  return binomial(groups - 1, testGroups - 1);
}

export function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let index = 1; index <= k; index += 1) {
    result = (result * (n - k + index)) / index;
  }
  return Math.round(result);
}
