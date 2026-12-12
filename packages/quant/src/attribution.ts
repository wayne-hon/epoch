/**
 * L5 monitoring and attribution (pure, no I/O).
 *
 * Three questions, three functions:
 * - where the relative return came from (`brinsonAttribution`),
 * - whether an edge is fading (`alphaDecay`),
 * - what live trading did differently from the backtest (`backtestLiveDrift`).
 *
 * Units: every return / weight is a **decimal fraction** (`0.05` = 5%), never a
 * percent number. Missing data is represented as `null`, never coerced to `0`.
 */

export interface BrinsonSegment {
  /** Segment / sector label. */
  name: string;
  /** Portfolio weight within the segment universe (decimal, e.g. 0.12). */
  portfolioWeight: number;
  /** Benchmark weight within the segment universe (decimal). */
  benchmarkWeight: number;
  /** Segment return in the portfolio (decimal). */
  portfolioReturn: number;
  /** Segment return in the benchmark (decimal). */
  benchmarkReturn: number;
}

export interface BrinsonContribution extends BrinsonSegment {
  /** (wp − wb) · rb */
  allocation: number;
  /** wb · (rp − rb) */
  selection: number;
  /** (wp − wb) · (rp − rb) */
  interaction: number;
  /** Sum of the three effects. */
  total: number;
}

export interface BrinsonResult {
  /** Allocation effect, summed over segments. */
  allocation: number;
  /** Selection effect, summed over segments. */
  selection: number;
  /** Interaction effect, summed over segments. */
  interaction: number;
  /** Active return: Rp − Rb. */
  activeReturn: number;
  /** Portfolio total return implied by the segments. */
  portfolioReturn: number;
  /** Benchmark total return implied by the segments. */
  benchmarkReturn: number;
  /** `activeReturn − (allocation + selection + interaction)`; must be ~0. */
  residual: number;
  /** True when the three effects reconcile to the active return. */
  consistent: boolean;
  /** Per-segment breakdown, in input order. */
  contributions: BrinsonContribution[];
  /** Non-fatal input notes (e.g. weights that do not sum to 1). */
  warnings: string[];
}

const WEIGHT_TOLERANCE = 1e-6;
const RECONCILE_TOLERANCE = 1e-9;

/**
 * Classic Brinson attribution (allocation + selection + interaction).
 *
 * The identity is exact:
 * `Σ wp·rp − Σ wb·rb = Σ(wp−wb)·rb + Σ wb·(rp−rb) + Σ(wp−wb)·(rp−rb)`.
 *
 * Weights are expected to sum to 1; when they do not we still compute the same
 * identity but record a warning instead of silently normalising (normalising
 * would hide a broken ledger). Throws `RangeError` on non-finite inputs.
 */
export function brinsonAttribution(input: {
  portfolio: readonly BrinsonSegment[];
  benchmark: readonly BrinsonSegment[];
  segments: readonly BrinsonSegment[];
}): BrinsonResult {
  const segments = input.segments;
  const warnings: string[] = [];
  const contributions: BrinsonContribution[] = [];
  let allocation = 0;
  let selection = 0;
  let interaction = 0;
  let portfolioReturn = 0;
  let benchmarkReturn = 0;

  for (const segment of segments) {
    for (const [label, value] of Object.entries(segment)) {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new RangeError(`Brinson 段 ${segment.name} 的 ${label} 必须为有限数`);
      }
    }
    const allocationEffect =
      (segment.portfolioWeight - segment.benchmarkWeight) * segment.benchmarkReturn;
    const selectionEffect =
      segment.benchmarkWeight * (segment.portfolioReturn - segment.benchmarkReturn);
    const interactionEffect =
      (segment.portfolioWeight - segment.benchmarkWeight) *
      (segment.portfolioReturn - segment.benchmarkReturn);
    const total = allocationEffect + selectionEffect + interactionEffect;
    contributions.push({
      ...segment,
      allocation: allocationEffect,
      selection: selectionEffect,
      interaction: interactionEffect,
      total,
    });
    allocation += allocationEffect;
    selection += selectionEffect;
    interaction += interactionEffect;
    portfolioReturn += segment.portfolioWeight * segment.portfolioReturn;
    benchmarkReturn += segment.benchmarkWeight * segment.benchmarkReturn;
  }

  const portfolioWeight = segments.reduce((sum, segment) => sum + segment.portfolioWeight, 0);
  const benchmarkWeight = segments.reduce((sum, segment) => sum + segment.benchmarkWeight, 0);
  if (Math.abs(portfolioWeight - 1) > WEIGHT_TOLERANCE) {
    warnings.push(`组合权重合计 ${portfolioWeight.toFixed(6)} ≠ 1`);
  }
  if (Math.abs(benchmarkWeight - 1) > WEIGHT_TOLERANCE) {
    warnings.push(`基准权重合计 ${benchmarkWeight.toFixed(6)} ≠ 1`);
  }
  if (input.portfolio.length !== segments.length) {
    warnings.push("portfolio 明细与 segments 数量不一致，以 segments 为准");
  }
  if (input.benchmark.length !== segments.length) {
    warnings.push("benchmark 明细与 segments 数量不一致，以 segments 为准");
  }

  const activeReturn = portfolioReturn - benchmarkReturn;
  const residual = activeReturn - (allocation + selection + interaction);
  return {
    allocation,
    selection,
    interaction,
    activeReturn,
    portfolioReturn,
    benchmarkReturn,
    residual,
    consistent: Math.abs(residual) <= RECONCILE_TOLERANCE,
    contributions,
    warnings,
  };
}

export interface AlphaDecayThresholds {
  /** Rolling window length in trading days. Default 60. */
  window: number;
  /** Ratio of current to reference Sharpe at which decay starts. Default 0.5. */
  decayRatio: number;
  /** Ratio at which the strategy is halted / downgraded. Default 0.3. */
  haltRatio: number;
}

/** Playbook defaults: rolling 60-day Sharpe, decay below 50%, halt below 30%. */
export const DEFAULT_ALPHA_DECAY_THRESHOLDS: AlphaDecayThresholds = {
  window: 60,
  decayRatio: 0.5,
  haltRatio: 0.3,
};

export interface AlphaDecayInput {
  /** Rolling Sharpe observations, oldest → newest (one per trading day). */
  rollingSharpe: readonly number[];
  /**
   * Reference (inception / peak) Sharpe. Defaults to the trailing-window peak,
   * which is the conservative choice: decay is measured against the best the
   * strategy has recently been, not against an optimistic hand-picked number.
   */
  referenceSharpe?: number | null;
  thresholds?: Partial<AlphaDecayThresholds>;
}

export interface AlphaDecayResult {
  status: "ok" | "decay" | "halt";
  /** What the monitor should do: keep, de-weight, or downgrade. */
  action: "keep" | "deweight" | "downgrade";
  currentSharpe: number | null;
  referenceSharpe: number | null;
  /** current / reference, or null when it cannot be computed. */
  ratio: number | null;
  observations: number;
  /** False when fewer than `window` observations exist (status stays `ok`). */
  sufficient: boolean;
  reasons: string[];
}

/**
 * Alpha-decay status from a rolling Sharpe series.
 *
 * - ratio ≤ 30% → `halt` / `downgrade`
 * - ratio ≤ 50% → `decay` / `deweight`
 * - otherwise   → `ok` / `keep`
 *
 * With fewer than `window` observations the status is `ok` but `sufficient` is
 * false and the reason is recorded: a short sample is not evidence of health.
 */
export function alphaDecay(input: AlphaDecayInput): AlphaDecayResult {
  const thresholds: AlphaDecayThresholds = {
    ...DEFAULT_ALPHA_DECAY_THRESHOLDS,
    ...input.thresholds,
  };
  if (!Number.isInteger(thresholds.window) || thresholds.window < 2) {
    throw new RangeError("alphaDecay window 必须是 >= 2 的整数");
  }
  if (
    !(thresholds.haltRatio > 0) ||
    !(thresholds.decayRatio > thresholds.haltRatio) ||
    !(thresholds.decayRatio < 1)
  ) {
    throw new RangeError("alphaDecay 阈值必须满足 0 < haltRatio < decayRatio < 1");
  }
  const series = input.rollingSharpe;
  for (const value of series) {
    if (!Number.isFinite(value)) {
      throw new RangeError("rollingSharpe 必须全部为有限数");
    }
  }

  const observations = series.length;
  const windowValues = series.slice(Math.max(0, observations - thresholds.window));
  const currentSharpe = windowValues.at(-1) ?? null;
  const referenceSharpe =
    input.referenceSharpe !== undefined && input.referenceSharpe !== null
      ? input.referenceSharpe
      : windowValues.length > 0
        ? Math.max(...windowValues)
        : null;
  if (referenceSharpe !== null && !Number.isFinite(referenceSharpe)) {
    throw new RangeError("referenceSharpe 必须为有限数");
  }

  const reasons: string[] = [];
  const sufficient = observations >= thresholds.window;
  if (!sufficient) {
    reasons.push(
      `滚动样本 ${observations} < ${thresholds.window} 日，尚不足以判定 Alpha 衰减（按 ok 处理但不算证据）`,
    );
  }

  let status: AlphaDecayResult["status"] = "ok";
  let ratio: number | null = null;
  // A short sample is not evidence either way: keep the status `ok` (no
  // automatic de-weighting on noise) but report `sufficient: false`.
  if (sufficient && currentSharpe !== null && referenceSharpe !== null) {
    if (referenceSharpe > 0) {
      ratio = currentSharpe / referenceSharpe;
      if (ratio <= thresholds.haltRatio) {
        status = "halt";
        reasons.push(
          `滚动 Sharpe ${currentSharpe.toFixed(2)} 仅为参考值 ${referenceSharpe.toFixed(
            2,
          )} 的 ${(ratio * 100).toFixed(1)}%（≤ ${(thresholds.haltRatio * 100).toFixed(0)}%）`,
        );
      } else if (ratio <= thresholds.decayRatio) {
        status = "decay";
        reasons.push(
          `滚动 Sharpe ${currentSharpe.toFixed(2)} 仅为参考值 ${referenceSharpe.toFixed(
            2,
          )} 的 ${(ratio * 100).toFixed(1)}%（≤ ${(thresholds.decayRatio * 100).toFixed(0)}%）`,
        );
      }
    } else if (currentSharpe <= 0) {
      status = "halt";
      reasons.push(
        `参考 Sharpe ${referenceSharpe.toFixed(2)} 非正且当前 Sharpe ${currentSharpe.toFixed(
          2,
        )} ≤ 0：按 halt 处理`,
      );
    } else {
      reasons.push(`参考 Sharpe ${referenceSharpe.toFixed(2)} 非正，无法计算衰减比例`);
    }
  }
  if (status === "ok" && sufficient) {
    reasons.push("滚动 Sharpe 未跌破衰减阈值");
  }

  const action = status === "halt" ? "downgrade" : status === "decay" ? "deweight" : "keep";
  return {
    status,
    action,
    currentSharpe,
    referenceSharpe,
    ratio,
    observations,
    sufficient,
    reasons,
  };
}

/** The four reconciliation blocks for a backtest-vs-live comparison (bps of NAV). */
export type DriftBlock = "execution" | "instrument" | "timing" | "cost";

export interface DriftBlockBps {
  /** Slippage between decision price and fill price, bps of NAV. */
  executionBps?: number | null;
  /** Universe / instrument-selection difference, bps of NAV. */
  instrumentBps?: number | null;
  /** Entry / exit timing difference, bps of NAV. */
  timingBps?: number | null;
  /** Fees, tax and other frictions, bps of NAV. */
  costBps?: number | null;
}

export interface DriftBlockDelta {
  expected: number | null;
  realized: number | null;
  /** realized − expected; null when either side is missing. */
  drift: number | null;
}

export interface BacktestLiveDriftInput {
  /** Backtest expectations, measured with the same four-block methodology. */
  expected: DriftBlockBps;
  /** Live results, measured with the same four-block methodology. */
  realized: DriftBlockBps;
}

export interface BacktestLiveDriftResult {
  execution: DriftBlockDelta;
  instrument: DriftBlockDelta;
  timing: DriftBlockDelta;
  cost: DriftBlockDelta;
  /** realized − expected total, null unless all four blocks have both sides. */
  totalBps: number | null;
  expectedTotalBps: number | null;
  realizedTotalBps: number | null;
  /** Blocks missing on at least one side. */
  missing: DriftBlock[];
  reasons: string[];
}

const DRIFT_FIELDS: ReadonlyArray<readonly [DriftBlock, keyof DriftBlockBps]> = [
  ["execution", "executionBps"],
  ["instrument", "instrumentBps"],
  ["timing", "timingBps"],
  ["cost", "costBps"],
];

/**
 * Decompose the backtest → live gap into execution / instrument / timing / cost.
 * Each block is measured in the same way on both sides (bps of NAV), so the
 * drift is a plain difference. Missing data returns `null` for that block and
 * for the total — we never fill a hole with zero, because "no data" and "no
 * drift" are different facts.
 */
export function backtestLiveDrift(input: BacktestLiveDriftInput): BacktestLiveDriftResult {
  const result = {} as Record<DriftBlock, DriftBlockDelta>;
  const missing: DriftBlock[] = [];
  const reasons: string[] = [];
  let expectedTotal = 0;
  let realizedTotal = 0;
  let complete = true;

  for (const [block, field] of DRIFT_FIELDS) {
    const expectedValue = input.expected[field];
    const realizedValue = input.realized[field];
    if (expectedValue !== undefined && expectedValue !== null && !Number.isFinite(expectedValue)) {
      throw new RangeError(`expected.${field} 必须为有限数或 null`);
    }
    if (realizedValue !== undefined && realizedValue !== null && !Number.isFinite(realizedValue)) {
      throw new RangeError(`realized.${field} 必须为有限数或 null`);
    }
    const expected = expectedValue ?? null;
    const realized = realizedValue ?? null;
    const drift = expected !== null && realized !== null ? realized - expected : null;
    if (drift === null) {
      complete = false;
      missing.push(block);
      reasons.push(`${block} 块缺少数据：返回 null（不按 0 计）`);
    } else {
      expectedTotal += expected ?? 0;
      realizedTotal += realized ?? 0;
    }
    result[block] = { expected, realized, drift };
  }

  return {
    ...result,
    totalBps: complete ? realizedTotal - expectedTotal : null,
    expectedTotalBps: complete ? expectedTotal : null,
    realizedTotalBps: complete ? realizedTotal : null,
    missing,
    reasons,
  };
}
