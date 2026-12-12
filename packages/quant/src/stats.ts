import { mulberry32, normalCdf, normalPpf } from "./numeric";

/**
 * Probabilistic Sharpe Ratio (Bailey & López de Prado, 2012).
 *
 * @param srPerPeriod Estimated per-period Sharpe (not annualised).
 * @param observations Number of return observations.
 * @param skew Sample skewness.
 * @param kurt Sample kurtosis (3 = normal).
 * @param benchmarkSr Per-period Sharpe to beat.
 */
export function probabilisticSharpe(
  srPerPeriod: number,
  observations: number,
  skew: number,
  kurt: number,
  benchmarkSr = 0,
): number {
  if (observations < 3) return 0;
  const numerator = (srPerPeriod - benchmarkSr) * Math.sqrt(observations - 1);
  const denominator = Math.sqrt(
    Math.max(1e-12, 1 - skew * srPerPeriod + ((kurt - 1) / 4) * srPerPeriod ** 2),
  );
  return normalCdf(numerator / denominator);
}

const EULER_GAMMA = 0.577_215_664_901_532_9;

/**
 * Expected maximum Sharpe across `trials` independent null strategies.
 * Used as the null benchmark inside the Deflated Sharpe Ratio.
 */
export function expectedMaxSharpe(trials: number, srStandardDeviation: number): number {
  if (trials <= 1 || srStandardDeviation <= 0) return 0;
  const n = trials;
  return (
    srStandardDeviation *
    ((1 - EULER_GAMMA) * normalPpf(1 - 1 / n) + EULER_GAMMA * normalPpf(1 - 1 / (n * Math.E)))
  );
}

export interface DeflatedSharpeInput {
  srPerPeriod: number;
  observations: number;
  skew: number;
  kurt: number;
  trials: number;
  /** Standard deviation of the Sharpe ratios across all trials. */
  srStandardDeviation: number;
}

/** Deflated Sharpe Ratio: PSR measured against the expected maximum of N trials. */
export function deflatedSharpe(input: DeflatedSharpeInput): number {
  const benchmark = expectedMaxSharpe(input.trials, input.srStandardDeviation);
  return probabilisticSharpe(
    input.srPerPeriod,
    input.observations,
    input.skew,
    input.kurt,
    benchmark,
  );
}

export interface PboResult {
  pbo: number;
  /** Logit of the out-of-sample rank for each combination. */
  logits: number[];
  combinations: number;
}

/**
 * Probability of Backtest Overfitting via CSCV (Bailey, Borwein, López de Prado
 * & Zhu, 2014).
 *
 * `matrix` is periods × trials. Rows are split into `blocks` contiguous groups;
 * every way of choosing half of them as in-sample is evaluated, and we count how
 * often the in-sample winner lands below the out-of-sample median.
 */
export function probabilityOfBacktestOverfitting(
  matrix: readonly (readonly number[])[],
  blocks = 8,
): PboResult {
  const periods = matrix.length;
  const trials = matrix[0]?.length ?? 0;
  if (periods < blocks * 2 || trials < 2) {
    return { pbo: 0, logits: [], combinations: 0 };
  }

  const blockSize = Math.floor(periods / blocks);
  const halves = Math.floor(blocks / 2);
  const combinations = choose([...Array(blocks).keys()], halves);

  const logits: number[] = [];
  let overfit = 0;

  for (const inSampleBlocks of combinations) {
    const inSet = new Set(inSampleBlocks);
    const isScores: number[] = Array.from({ length: trials }, () => 0);
    const oosScores: number[] = Array.from({ length: trials }, () => 0);
    let isCount = 0;
    let oosCount = 0;

    for (let block = 0; block < blocks; block += 1) {
      const from = block * blockSize;
      const to = block === blocks - 1 ? periods : from + blockSize;
      const target = inSet.has(block) ? isScores : oosScores;
      for (let row = from; row < to; row += 1) {
        const values = matrix[row];
        if (!values) continue;
        for (let trial = 0; trial < trials; trial += 1) {
          target[trial] = (target[trial] ?? 0) + (values[trial] ?? 0);
        }
      }
      if (inSet.has(block)) isCount += to - from;
      else oosCount += to - from;
    }

    const isSharpe = isScores.map((total) => (isCount > 0 ? total / isCount : 0));
    const oosSharpe = oosScores.map((total) => (oosCount > 0 ? total / oosCount : 0));

    let winner = 0;
    for (let trial = 1; trial < trials; trial += 1) {
      if ((isSharpe[trial] ?? 0) > (isSharpe[winner] ?? 0)) winner = trial;
    }

    const winnerOos = oosSharpe[winner] ?? 0;
    let rank = 1;
    for (let trial = 0; trial < trials; trial += 1) {
      if ((oosSharpe[trial] ?? 0) < winnerOos) rank += 1;
    }
    const omega = rank / (trials + 1);
    const logit = Math.log(omega / (1 - omega));
    logits.push(logit);
    if (logit <= 0) overfit += 1;
  }

  return {
    pbo: combinations.length > 0 ? overfit / combinations.length : 0,
    logits,
    combinations: combinations.length,
  };
}

/** Percentile bootstrap confidence interval for a statistic. */
export function bootstrapInterval(
  values: readonly number[],
  statistic: (sample: number[]) => number,
  options: { iterations?: number; seed?: number; level?: number } = {},
): { low: number; high: number; point: number } {
  const iterations = options.iterations ?? 400;
  const level = options.level ?? 0.95;
  if (values.length < 3) return { low: 0, high: 0, point: statistic([...values]) };

  const random = mulberry32(options.seed ?? 0xc0ffee);
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const draw: number[] = [];
    for (let index = 0; index < values.length; index += 1) {
      draw.push(values[Math.floor(random() * values.length)] ?? 0);
    }
    samples.push(statistic(draw));
  }
  samples.sort((a, b) => a - b);
  const lowerIndex = Math.max(0, Math.floor(((1 - level) / 2) * samples.length));
  const upperIndex = Math.min(
    samples.length - 1,
    Math.ceil((1 - (1 - level) / 2) * samples.length) - 1,
  );
  return {
    low: samples[lowerIndex] ?? 0,
    high: samples[upperIndex] ?? 0,
    point: statistic([...values]),
  };
}

function choose<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  if (k > items.length) return [];
  const [head, ...tail] = items;
  if (head === undefined) return [];
  return [...choose(tail, k - 1).map((rest) => [head, ...rest]), ...choose(tail, k)];
}
