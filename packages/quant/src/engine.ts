import { type Candle, smaCrossStrategy } from "@epoch/core";
import { type CostModel, resolveCosts, zeroAlphaPanel } from "./costs";
import { annualisedSharpe, kurtosis, maxDrawdown, mean, skewness, stdev } from "./numeric";
import { type SimulationResult, simulateWindow } from "./simulate";
import { type IndexFold, walkForwardFolds } from "./splits";
import { deflatedSharpe, probabilisticSharpe, probabilityOfBacktestOverfitting } from "./stats";

export interface Variant {
  fast: number;
  slow: number;
}

export interface GateThresholds {
  minSharpe: number;
  minDsr: number;
  maxPbo: number;
  minNetReturn: number;
  /** Maximum tolerated share of the headline Sharpe explained by manufacturing. */
  maxManufacturedShare: number;
}

export const DEFAULT_GATES: GateThresholds = {
  minSharpe: 1.2,
  minDsr: 0.95,
  maxPbo: 0.3,
  minNetReturn: 0,
  maxManufacturedShare: 0.6,
};

export interface ScoreLambdas {
  drift: number;
  complexity: number;
  costSensitivity: number;
  trials: number;
  fragility: number;
}

export const DEFAULT_LAMBDAS: ScoreLambdas = {
  drift: 0.5,
  complexity: 0.15,
  costSensitivity: 20,
  trials: 0.05,
  fragility: 1,
};

/**
 * What the feed that produced the candles can honestly promise.
 *
 * The engine never talks to a provider itself, so the caller resolves this
 * declaration (see `resolveDataQuality()` in the API). Absence means "unknown",
 * which must be read as *not* point-in-time: being quiet is never a promise.
 */
export interface DataQualityInput {
  /** Identifier of the underlying feed, e.g. "synthetic" or "tushare". */
  source: string;
  /** True only when the feed can reconstruct what a consumer could observe then. */
  pointInTime: boolean;
  /** Typical minutes between a bar closing and it becoming queryable here. */
  delayMinutes: number;
  /** ISO-8601 instant at which this declaration was measured, when known. */
  asOf?: string;
  /** Extra degradation notes supplied by the resolution layer (e.g. unknown provider). */
  warnings?: readonly string[];
  /**
   * Language of the *generic* degradation copy this engine appends to
   * `dataQuality.warnings` / `report.notes`. Defaults to `zh` so existing
   * callers are byte-identical. Warnings supplied in {@link warnings} are data
   * and are never translated here; the API layer localizes its own copy.
   */
  locale?: "zh" | "en";
}

/** How much the data source weakens the out-of-sample evidence in a report. */
export interface DataQualityReport {
  source: string;
  pointInTime: boolean;
  delayMinutes: number;
  asOf: string | null;
  /** True when the report must not be read as trustworthy out-of-sample proof. */
  degraded: boolean;
  warnings: string[];
}

export interface ValidateOptions {
  candles: readonly Candle[];
  variants: readonly Variant[];
  folds?: number;
  embargoBars?: number;
  horizonBars?: number;
  capital?: number;
  lotSize?: number;
  priceLimitPct?: number | null;
  averageDailyNotional?: number | null;
  costs?: Partial<CostModel>;
  periodsPerYear?: number;
  trials?: number;
  /**
   * Dispersion of Sharpe ratios across *all* attempts ever made for this
   * hypothesis. When the current run only evaluates one variant, this is the
   * only way Deflated Sharpe can price the search honestly.
   */
  srStandardDeviation?: number;
  gates?: Partial<GateThresholds>;
  lambdas?: Partial<ScoreLambdas>;
  /** Run the zero-alpha manufacturing calibration (adds one extra pass). */
  calibrate?: boolean;
  seed?: number;
  /** Minimum bars required before a strategy is considered testable. */
  minBars?: number;
  /**
   * Capability declaration of the data source behind `candles`. Omitted means
   * unknown and is treated as non-PIT (fail-closed).
   */
  dataQuality?: DataQualityInput;
}

export interface VariantReport {
  id: string;
  fast: number;
  slow: number;
  /** Full-sample annualised Sharpe, before selection. */
  inSampleSharpe: number;
  inSampleReturn: number;
  /** Mean out-of-sample fold return. */
  meanFoldReturn: number;
  timesSelected: number;
  blockedBuys: number;
  blockedSells: number;
  turnover: number;
}

export interface FoldReport {
  index: number;
  from: string;
  to: string;
  bars: number;
  selected: string | null;
  inSampleSharpe: number | null;
  outOfSampleReturn: number;
  blockedBuys: number;
  blockedSells: number;
}

export interface PathReport {
  returns: number[];
  equity: number[];
  sharpe: number;
  annualReturn: number;
  totalReturn: number;
  maxDrawdown: number;
  vol: number;
  bars: number;
  blockedBuys: number;
  blockedSells: number;
  turnover: number;
}

export interface StatisticsReport {
  observations: number;
  trials: number;
  /** Legs blended into the reported book; 1 here because one strategy is reported. */
  legs: number;
  skew: number;
  kurt: number;
  psr: number;
  dsr: number;
  pbo: number;
  pboCombinations: number;
  srStandardDeviation: number;
  /** True when the dispersion was a conservative fallback, not observed. */
  dsrSrStdEstimated: boolean;
}

export interface ManufacturingReport {
  enabled: boolean;
  /** Sharpe the same pipeline reports on a zero-alpha surrogate. */
  manufacturedSharpe: number;
  /** headline Sharpe − manufactured Sharpe. */
  overstatement: number;
  manufacturedShare: number;
}

export interface GateCheck {
  label: string;
  value: number;
  threshold: number;
  passed: boolean;
  unit: "ratio" | "probability" | "percent";
}

export interface GateReport {
  id: "code" | "paper" | "small_capital";
  label: string;
  status: "passed" | "failed" | "pending";
  reason: string;
  checks: GateCheck[];
}

export interface ScoreReport {
  total: number;
  terms: {
    ir: number;
    drift: number;
    complexity: number;
    costSensitivity: number;
    trials: number;
    fragility: number;
  };
}

export interface ValidationReport {
  window: { from: string; to: string; bars: number };
  /**
   * Data-source capability declaration, normalised into the report so every
   * consumer knows whether the out-of-sample claim is trustworthy.
   */
  dataQuality: DataQualityReport;
  folds: FoldReport[];
  variants: VariantReport[];
  selected: PathReport & { variable: string };
  statistics: StatisticsReport;
  manufacturing: ManufacturingReport;
  costSensitivity: number;
  fragility: number;
  kEffective: number;
  score: ScoreReport;
  gates: GateReport[];
  notes: string[];
}

interface PreparedVariant {
  variant: Variant;
  id: string;
  exposure: number[];
  folds: Array<{ fold: IndexFold; result: SimulationResult }>;
  inSample: SimulationResult;
}

export function validateStrategySet(options: ValidateOptions): ValidationReport {
  const candles = options.candles;
  const variants = options.variants.filter((variant) => variant.slow > variant.fast);
  if (variants.length === 0)
    throw new RangeError("At least one variant with slow > fast is required");
  if (candles.length < (options.minBars ?? 260)) {
    throw new RangeError(`Need at least ${options.minBars ?? 260} bars to validate`);
  }

  const dataQuality = describeDataQuality(options.dataQuality);

  const foldsCount = Math.max(3, Math.floor(options.folds ?? 6));
  const embargoBars = Math.max(0, Math.floor(options.embargoBars ?? 5));
  const horizonBars = Math.max(0, Math.floor(options.horizonBars ?? 1));
  const capital = options.capital ?? 1_000_000;
  const costs = resolveCosts(options.costs);
  const periodsPerYear = options.periodsPerYear ?? 252;
  const folds = walkForwardFolds(candles.length, {
    folds: foldsCount,
    embargoBars,
    horizonBars,
    minTrainBars: 120,
  });
  if (folds.length < 2) throw new RangeError("Not enough history for the requested fold count");

  const execution = {
    capital,
    lotSize: options.lotSize ?? 1,
    priceLimitPct: options.priceLimitPct ?? null,
    costs,
    averageDailyNotional: options.averageDailyNotional ?? null,
  };

  const headline = prepare(candles, variants, folds, execution, periodsPerYear);
  const path = selectPath(headline, periodsPerYear);
  const stats = summarise(
    headline,
    path,
    periodsPerYear,
    options.trials ?? variants.length,
    options.srStandardDeviation,
  );

  const manufactured =
    options.calibrate === false
      ? { enabled: false, manufacturedSharpe: 0, overstatement: 0, manufacturedShare: 0 }
      : calibrate(candles, variants, folds, execution, periodsPerYear, options.seed ?? 0x5eed);

  const overstatement = Math.max(0, path.report.sharpe - manufactured.manufacturedSharpe);
  const manufacturedReport: ManufacturingReport = {
    ...manufactured,
    overstatement,
    manufacturedShare:
      path.report.sharpe > 0 ? manufactured.manufacturedSharpe / path.report.sharpe : 0,
  };

  const years = Math.max(path.report.bars / periodsPerYear, 1 / periodsPerYear);
  const costSensitivity = (path.report.turnover / years) * 1e-4;

  const fragility = computeFragility(path, periodsPerYear);
  const kEffective = 2 + Math.log2(variants.length);
  const gates = evaluateGates(options.gates, {
    sharpe: path.report.sharpe,
    dsr: stats.dsr,
    pbo: stats.pbo,
    netReturn: path.report.totalReturn,
    manufacturedShare: manufacturedReport.manufacturedShare,
    observations: stats.observations,
    pointInTime: dataQuality.pointInTime,
  });
  const score = computeScore({
    lambdas: { ...DEFAULT_LAMBDAS, ...options.lambdas },
    sharpe: path.report.sharpe,
    drift: Math.abs(mean(headline.map((item) => item.inSample.sharpe)) - path.report.sharpe),
    kEffective,
    costSensitivity,
    trials: stats.trials,
    fragility,
  });

  const notes: string[] = [];
  if (manufacturedReport.manufacturedShare > 0.5) {
    notes.push(
      "超过一半的样本内 Sharpe 可由同一流水线在零 alpha 替代面板上复现，视为选择偏差而非真实优势。",
    );
  }
  if (stats.pbo >= DEFAULT_GATES.maxPbo) {
    notes.push("PBO 偏高：样本内最优在样本外经常落到中位数以下，说明选择过程本身过拟合。");
  }
  if (path.report.blockedBuys + path.report.blockedSells === 0) {
    notes.push("本次回测没有触发涨跌停阻塞；若标的存在连续涨跌停，实际成交率会更低。");
  }
  // Surface data-quality degradation in `notes` too, so clients that only render
  // the legacy note list cannot miss a non-PIT source.
  notes.push(...dataQuality.warnings);
  notes.push("GATE 02/03 需要真实模拟盘与真实成交，系统不会自动判定通过。");

  return {
    window: {
      from: candles[0]?.time.slice(0, 10) ?? "",
      to: candles[candles.length - 1]?.time.slice(0, 10) ?? "",
      bars: candles.length,
    },
    dataQuality,
    folds: headline[0]!.folds.map((entry, index) => {
      const candleFrom = candles[entry.fold.testStart];
      const candleTo = candles[Math.max(entry.fold.testStart, entry.fold.testEnd - 1)];
      const selected = path.selections[index];
      const selectedVariant = selected ? headline.find((item) => item.id === selected) : undefined;
      const selectedFold = selectedVariant?.folds[index];
      return {
        index,
        from: candleFrom?.time.slice(0, 10) ?? "",
        to: candleTo?.time.slice(0, 10) ?? "",
        bars: entry.fold.testEnd - entry.fold.testStart,
        selected: selected ?? null,
        inSampleSharpe: path.inSampleSharpes[index] ?? null,
        outOfSampleReturn: selectedFold?.result.netReturn ?? 0,
        blockedBuys: selectedFold?.result.blockedBuys ?? 0,
        blockedSells: selectedFold?.result.blockedSells ?? 0,
      };
    }),
    variants: headline
      .map((item) => ({
        id: item.id,
        fast: item.variant.fast,
        slow: item.variant.slow,
        inSampleSharpe: item.inSample.sharpe,
        inSampleReturn: item.inSample.netReturn,
        meanFoldReturn: mean(item.folds.map((fold) => fold.result.netReturn)),
        timesSelected: path.selections.filter((id) => id === item.id).length,
        blockedBuys: item.folds.reduce((sum, fold) => sum + fold.result.blockedBuys, 0),
        blockedSells: item.folds.reduce((sum, fold) => sum + fold.result.blockedSells, 0),
        turnover: item.folds.reduce((sum, fold) => sum + fold.result.turnover, 0),
      }))
      .sort((a, b) => b.inSampleSharpe - a.inSampleSharpe),
    selected: {
      ...path.report,
      variable: path.selections.filter(Boolean).join(" → "),
    },
    statistics: stats,
    manufacturing: manufacturedReport,
    costSensitivity,
    fragility,
    kEffective,
    score,
    gates,
    notes,
  };
}

interface ExecutionSettings {
  capital: number;
  lotSize: number;
  priceLimitPct: number | null;
  costs: CostModel;
  averageDailyNotional: number | null;
}

interface PreparedVariantWithSharpe extends PreparedVariant {
  inSample: SimulationResult & { sharpe: number };
  /** Simulation over the whole out-of-sample region, used for CSCV/PBO. */
  oos: SimulationResult;
}

function prepare(
  candles: readonly Candle[],
  variants: readonly Variant[],
  folds: readonly IndexFold[],
  execution: ExecutionSettings,
  periodsPerYear: number,
): PreparedVariantWithSharpe[] {
  return variants.map((variant) => {
    const strategy = smaCrossStrategy(variant.fast, variant.slow);
    const exposure = strategy.targetExposure(candles);
    const foldResults = folds.map((fold) => ({
      fold,
      result: simulateWindow(
        candles,
        exposure,
        { start: fold.testStart, end: fold.testEnd },
        execution,
      ),
    }));
    const inSample = simulateWindow(
      candles,
      exposure,
      { start: 1, end: candles.length },
      execution,
    );
    const oos = simulateWindow(
      candles,
      exposure,
      { start: folds[0]?.testStart ?? 1, end: candles.length },
      execution,
    );
    return {
      variant,
      id: strategy.id,
      exposure,
      folds: foldResults,
      inSample: { ...inSample, sharpe: annualisedSharpe(inSample.returns, periodsPerYear) },
      oos,
    };
  });
}

interface SelectedPath {
  selections: Array<string | null>;
  inSampleSharpes: Array<number | null>;
  /** Out-of-sample returns per selected fold, kept for leave-one-fold-out. */
  chunks: number[][];
  report: PathReport;
}

function selectPath(
  prepared: readonly PreparedVariantWithSharpe[],
  periodsPerYear: number,
): SelectedPath {
  const foldCount = prepared[0]?.folds.length ?? 0;
  const selections: Array<string | null> = [];
  const inSampleSharpes: Array<number | null> = [];
  const chunks: number[][] = [];
  const combined: number[] = [];
  const equity: number[] = [];
  let compounded = 1;
  let blockedBuys = 0;
  let blockedSells = 0;
  let turnover = 0;

  for (let index = 0; index < foldCount; index += 1) {
    if (index === 0) {
      selections.push(null);
      inSampleSharpes.push(null);
      continue;
    }

    let bestId: string | null = null;
    let bestSharpe = Number.NEGATIVE_INFINITY;
    for (const item of prepared) {
      const training = item.folds.slice(0, index).flatMap((entry) => entry.result.returns);
      const sharpe = annualisedSharpe(training, periodsPerYear);
      if (sharpe > bestSharpe) {
        bestSharpe = sharpe;
        bestId = item.id;
      }
    }

    selections.push(bestId);
    inSampleSharpes.push(Number.isFinite(bestSharpe) ? bestSharpe : null);

    const chosen = prepared.find((item) => item.id === bestId);
    const foldResult = chosen?.folds[index]?.result;
    if (foldResult) {
      blockedBuys += foldResult.blockedBuys;
      blockedSells += foldResult.blockedSells;
      turnover += foldResult.turnover;
      chunks.push([...foldResult.returns]);
      for (const value of foldResult.returns) {
        combined.push(value);
        compounded *= 1 + value;
        equity.push(compounded);
      }
    }
  }

  const sharpe = annualisedSharpe(combined, periodsPerYear);
  const years = combined.length / periodsPerYear;
  const annualReturn = years > 0 ? compounded ** (1 / years) - 1 : 0;

  return {
    selections,
    inSampleSharpes,
    chunks,
    report: {
      returns: combined,
      equity,
      sharpe,
      annualReturn,
      totalReturn: compounded - 1,
      maxDrawdown: maxDrawdown(equity),
      vol: stdev(combined) * Math.sqrt(periodsPerYear),
      bars: combined.length,
      blockedBuys,
      blockedSells,
      turnover,
    },
  };
}

function summarise(
  prepared: readonly PreparedVariantWithSharpe[],
  path: SelectedPath,
  periodsPerYear: number,
  trials: number,
  srStandardDeviationOverride?: number,
): StatisticsReport {
  const returns = path.report.returns;
  const observations = returns.length;
  const perPeriodSharpe =
    observations > 1 ? annualisedSharpe(returns, periodsPerYear) / Math.sqrt(periodsPerYear) : 0;
  const srValues = prepared.map((item) => item.inSample.sharpe / Math.sqrt(periodsPerYear));
  const observedSrStd = stdev(srValues);
  /**
   * A single-variant run has zero observed dispersion, which would make the
   * expected-max-Sharpe benchmark zero and DSR artificially perfect. Fall back to
   * a conservative prior; the report labels which source was used.
   */
  const srStd =
    srStandardDeviationOverride && srStandardDeviationOverride > 0
      ? srStandardDeviationOverride
      : observedSrStd > 1e-6
        ? observedSrStd
        : Math.max(0.25, Math.abs(perPeriodSharpe) * 0.5);
  const skew = skewness(returns);
  const kurt = kurtosis(returns);

  // CSCV needs a periods × trials matrix aligned in time. Every variant is
  // simulated over the same out-of-sample region, so row i is the same bar for
  // each trial.
  const oosLength = Math.min(...prepared.map((item) => item.oos.returns.length));
  const matrix: number[][] = [];
  for (let row = 0; row < oosLength; row += 1) {
    matrix.push(prepared.map((item) => item.oos.returns[row] ?? 0));
  }
  const pboResult = probabilityOfBacktestOverfitting(matrix, 8);

  return {
    observations,
    trials,
    legs: 1,
    skew,
    kurt,
    psr: probabilisticSharpe(perPeriodSharpe, observations, skew, kurt),
    dsr: deflatedSharpe({
      srPerPeriod: perPeriodSharpe,
      observations,
      skew,
      kurt,
      trials,
      srStandardDeviation: srStd,
    }),
    pbo: pboResult.pbo,
    pboCombinations: pboResult.combinations,
    srStandardDeviation: srStd * Math.sqrt(periodsPerYear),
    dsrSrStdEstimated: !(srStandardDeviationOverride && srStandardDeviationOverride > 0),
  };
}

function calibrate(
  candles: readonly Candle[],
  variants: readonly Variant[],
  folds: readonly IndexFold[],
  execution: ExecutionSettings,
  periodsPerYear: number,
  seed: number,
): { enabled: boolean; manufacturedSharpe: number } {
  const surrogate = zeroAlphaPanel(candles, { seed });
  const prepared = prepare(surrogate, variants, folds, execution, periodsPerYear);
  const path = selectPath(prepared, periodsPerYear);
  return { enabled: true, manufacturedSharpe: path.report.sharpe };
}

/**
 * Leave-one-fold-out fragility: how much of the headline Sharpe depends on a
 * single out-of-sample window. A robust strategy keeps most of its Sharpe when
 * any one fold is removed.
 */
function computeFragility(path: SelectedPath, periodsPerYear: number): number {
  const base = path.report.sharpe;
  if (base <= 0 || path.chunks.length < 2) return 0;
  let worst = 0;
  for (let index = 0; index < path.chunks.length; index += 1) {
    const without = path.chunks.filter((_, chunkIndex) => chunkIndex !== index).flat();
    if (without.length < 30) continue;
    const sharpe = annualisedSharpe(without, periodsPerYear);
    // A fold that flips the sign destroys the whole edge; cap the loss at 100%.
    worst = Math.max(worst, Math.min(1, Math.max(0, 1 - sharpe / base)));
  }
  return worst;
}

function computeScore(input: {
  lambdas: ScoreLambdas;
  sharpe: number;
  drift: number;
  kEffective: number;
  costSensitivity: number;
  trials: number;
  fragility: number;
}): ScoreReport {
  const terms = {
    ir: input.sharpe,
    drift: -input.lambdas.drift * input.drift,
    complexity: -input.lambdas.complexity * input.kEffective,
    costSensitivity: -input.lambdas.costSensitivity * input.costSensitivity,
    trials: -input.lambdas.trials * Math.log1p(input.trials),
    fragility: -input.lambdas.fragility * input.fragility,
  };
  return {
    total: Object.values(terms).reduce((sum, value) => sum + value, 0),
    terms,
  };
}

function evaluateGates(
  overrides: Partial<GateThresholds> | undefined,
  values: {
    sharpe: number;
    dsr: number;
    pbo: number;
    netReturn: number;
    manufacturedShare: number;
    observations: number;
    /** False when the data source is not point-in-time; forces GATE 01 to fail. */
    pointInTime: boolean;
  },
): GateReport[] {
  const gates = { ...DEFAULT_GATES, ...overrides };
  const checks: GateCheck[] = [
    {
      label: "样本外 Sharpe",
      value: values.sharpe,
      threshold: gates.minSharpe,
      passed: values.sharpe >= gates.minSharpe,
      unit: "ratio",
    },
    {
      label: "Deflated Sharpe",
      value: values.dsr,
      threshold: gates.minDsr,
      passed: values.dsr >= gates.minDsr,
      unit: "probability",
    },
    {
      label: "PBO（过拟合概率）",
      value: values.pbo,
      threshold: gates.maxPbo,
      passed: values.pbo <= gates.maxPbo,
      unit: "probability",
    },
    {
      label: "净收益",
      value: values.netReturn,
      threshold: gates.minNetReturn,
      passed: values.netReturn > gates.minNetReturn,
      unit: "percent",
    },
    {
      label: "制造占比（零 alpha 复现）",
      value: values.manufacturedShare,
      threshold: gates.maxManufacturedShare,
      passed: values.manufacturedShare <= gates.maxManufacturedShare,
      unit: "percent",
    },
    {
      // A statistical pass on non-PIT history is not evidence for live trading,
      // so the source capability is a hard gate rather than a soft note.
      label: "数据 PIT",
      value: values.pointInTime ? 1 : 0,
      threshold: 1,
      passed: values.pointInTime,
      unit: "ratio",
    },
  ];

  const codePassed = checks.every((check) => check.passed);
  const reason = codePassed
    ? "扣费、样本外与多重检验校正后仍成立。"
    : values.pointInTime
      ? "至少一项未达标，退回重做。"
      : "数据源非 PIT，数据 PIT 检查未通过；样本外结论不可作为上线依据，退回重做。";
  return [
    {
      id: "code",
      label: "GATE 01 代码验收",
      status: codePassed ? "passed" : "failed",
      reason,
      checks,
    },
    {
      id: "paper",
      label: "GATE 02 模拟盘",
      status: "pending",
      reason: "需要连续 3 个月真实行情与成交回报；当前仅有历史回测，不能判定。",
      checks: [],
    },
    {
      id: "small_capital",
      label: "GATE 03 小资金",
      status: "pending",
      reason: "需要 60 个交易日真实资金记录与回撤对比，系统不伪造通过。",
      checks: [],
    },
  ];
}

/**
 * Normalise a data-quality declaration into the report section and its
 * degradation warnings.
 *
 * Fail-closed by design: a caller that cannot say whether its feed is
 * point-in-time is treated as *not* point-in-time. Silence must never be read as
 * a promise that historical rows are revision-free.
 */
/**
 * The engine's own generic data-quality copy, in both API languages.
 *
 * `zh` is the historical default and must stay byte-identical to the previous
 * hard-coded strings; `en` is used when the caller declares `locale: "en"`.
 * Adding another language means adding a key here (see
 * `docs/subsystems/api-i18n.md` in the app layer).
 */
const DATA_QUALITY_COPY = {
  undeclared: {
    zh: "未声明数据质量，无法确认 PIT 能力，按非 PIT 处理（fail-closed）。",
    en: "Data quality was not declared, so PIT capability cannot be confirmed and it is treated as non-PIT (fail-closed).",
  },
  nonPit: {
    zh: "数据源非 PIT，历史可能被事后修订；样本外结论不可作为上线依据。",
    en: "The data source is not point-in-time; history may be revised after the fact, so out-of-sample conclusions cannot be used for a go-live decision.",
  },
  delay: {
    zh: (minutes: number) =>
      `数据源存在 ${minutes} 分钟延迟，回测成交假设需按延迟重算（本报告未自动调整）。`,
    en: (minutes: number) =>
      `The data source has a ${minutes}-minute delay; backtest execution assumptions must be recomputed with that delay (this report does not adjust them automatically).`,
  },
} as const;

function describeDataQuality(input: DataQualityInput | undefined): DataQualityReport {
  const source =
    typeof input?.source === "string" && input.source.trim().length > 0
      ? input.source.trim()
      : "unknown";
  const pointInTime = input?.pointInTime === true;
  const rawDelay = input?.delayMinutes;
  const delayMinutes =
    typeof rawDelay === "number" && Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : 0;
  const asOf = typeof input?.asOf === "string" && input.asOf.length > 0 ? input.asOf : null;
  // Only the engine's own generic copy follows the caller's locale; caller-
  // supplied warnings below are data and pass through verbatim.
  const locale = input?.locale === "en" ? "en" : "zh";

  const warnings: string[] = [];
  if (input === undefined) {
    warnings.push(DATA_QUALITY_COPY.undeclared[locale]);
  }
  for (const warning of input?.warnings ?? []) {
    if (typeof warning === "string" && warning.trim().length > 0) warnings.push(warning.trim());
  }
  if (!pointInTime) {
    warnings.push(DATA_QUALITY_COPY.nonPit[locale]);
  }
  if (delayMinutes > 0) {
    warnings.push(DATA_QUALITY_COPY.delay[locale](delayMinutes));
  }

  return { source, pointInTime, delayMinutes, asOf, degraded: !pointInTime, warnings };
}
