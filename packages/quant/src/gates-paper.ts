import { maxDrawdown } from "./numeric";

/**
 * GATE 02 (paper trading) / GATE 03 (small capital) evaluation.
 *
 * The code gate (GATE 01) is pure statistics on a backtest and is evaluated by
 * the validation engine. GATE 02/03 are different: they need *lived* evidence —
 * a daily NAV series from a simulated (then small real) book and the fills that
 * produced it. This module is the pure, deterministic judge of that evidence, so
 * the same numbers can be recomputed from the stored ledger at any time.
 *
 * The rules mirror `docs/design/quant-os.md` §3.5 and the promotion gates in
 * `lifecycle.ts`:
 *
 * - GATE 02: at least 60 trading days (≈3 months), positive cumulative return,
 *   max drawdown ≤ 20%, and at least one recorded fill (an empty ledger cannot
 *   prove execution friction is small).
 * - GATE 03: same discipline but held to the live-trading bar — 60 days and
 *   max drawdown ≤ 15%.
 *
 * Insufficient history is `pending`, never `failed`: a book that has only run
 * for 12 days has not been disproven, it simply has not been tested yet. A
 * `failed` verdict therefore always means "enough data, at least one rule
 * breached". Callers decide when to persist the result (`research_gates`).
 */

export type PaperGateMode = "paper" | "small_capital";

export type PaperGateStatus = "passed" | "failed" | "pending";

/** One daily net-asset-value observation (normally from `paper_nav`). */
export interface PaperNavObservation {
  /** Trading day, `YYYY-MM-DD`. */
  date: string;
  nav: number;
}

/** The subset of a fill the gate needs: when it happened and how big it was. */
export interface PaperFillObservation {
  /** Trading day, `YYYY-MM-DD`. */
  date: string;
  /** Executed notional of the fill. */
  notional: number;
}

/**
 * The backtest being compared against, when available.
 *
 * `cumulativeReturn` is a decimal (0.12 = +12%) measured over the backtest's own
 * window; the gate reports the absolute gap to the realised paper return, which
 * is the first question an operator asks when paper results diverge.
 */
export interface PaperBacktestReference {
  cumulativeReturn: number;
  /** Backtest max drawdown as a positive decimal magnitude; informational today. */
  maxDrawdown?: number;
}

/** Thresholds for one gate. */
export interface PaperGateRules {
  /** Minimum number of daily NAV observations. */
  minDays: number;
  /** Cumulative return must be strictly greater than this (default 0 = positive). */
  minCumulativeReturn: number;
  /** Maximum tolerated drawdown, as a positive decimal magnitude (0.2 = 20%). */
  maxDrawdown: number;
  /** Whether at least one fill must exist. */
  requireFills: boolean;
}

/** Defaults for GATE 02 (simulated book), aligned with `docs/design/quant-os.md` §3.5. */
export const DEFAULT_PAPER_GATE_RULES: PaperGateRules = {
  minDays: 60,
  minCumulativeReturn: 0,
  maxDrawdown: 0.2,
  requireFills: true,
};

/** Defaults for GATE 03 (small real capital): 60 days, drawdown ≤ 15%. */
export const DEFAULT_SMALL_CAPITAL_GATE_RULES: PaperGateRules = {
  minDays: 60,
  minCumulativeReturn: 0,
  maxDrawdown: 0.15,
  requireFills: true,
};

/** Derived metrics, all computed from the observed series (never from config). */
export interface PaperGateMetrics {
  /** Number of distinct daily observations. */
  days: number;
  /** End-to-NAV return over the series; null when there is no usable NAV. */
  cumulativeReturn: number | null;
  /** Max drawdown as a positive magnitude (0.18 = 18%); null with no series. */
  maxDrawdown: number | null;
  /** Share of up days; null with fewer than two day-over-day returns. */
  dailyWinRate: number | null;
  /** Average daily notional / NAV; null when NAV or fills are missing. */
  averageTurnover: number | null;
  /** Absolute cumulative-return gap versus the backtest; null without a backtest. */
  backtestDeviation: number | null;
}

export interface PaperGateCheck {
  label: string;
  passed: boolean;
  value: number;
  threshold: number;
  unit: "days" | "percent" | "ratio" | "count";
}

export interface PaperGateResult {
  gate: PaperGateMode;
  status: PaperGateStatus;
  metrics: PaperGateMetrics;
  checks: PaperGateCheck[];
  /** Why the gate is failed/pending; empty when it passed. */
  reasons: string[];
}

export interface EvaluatePaperGateInput {
  navSeries: readonly PaperNavObservation[];
  fills: readonly PaperFillObservation[];
  backtest?: PaperBacktestReference | null;
  /** Which gate to judge; defaults to `paper`. */
  gate?: PaperGateMode;
  /** Overrides merged over the gate's defaults. */
  rules?: Partial<PaperGateRules>;
}

/** Internal helper: date-keyed, de-duplicated, ascending NAV series. */
function normaliseNav(navSeries: readonly PaperNavObservation[]): PaperNavObservation[] {
  const byDate = new Map<string, PaperNavObservation>();
  for (const point of navSeries) {
    if (typeof point.date !== "string" || point.date.length === 0) continue;
    if (!Number.isFinite(point.nav)) continue;
    // A re-submitted day owns its latest snapshot; a Map set keeps that rule.
    byDate.set(point.date, point);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

function computeMetrics(
  navs: readonly PaperNavObservation[],
  fills: readonly PaperFillObservation[],
  backtest: PaperBacktestReference | null | undefined,
): PaperGateMetrics {
  const days = navs.length;
  if (days === 0) {
    return {
      days: 0,
      cumulativeReturn: null,
      maxDrawdown: null,
      dailyWinRate: null,
      averageTurnover: null,
      backtestDeviation: null,
    };
  }

  const first = navs[0]!;
  const last = navs[days - 1]!;
  const cumulativeReturn = first.nav > 0 ? last.nav / first.nav - 1 : null;
  const maxDrawdownMagnitude = -maxDrawdown(navs.map((point) => point.nav));

  // Up-day share: walk the sorted series, skipping undefined returns.
  let upDays = 0;
  let observedReturns = 0;
  for (let index = 1; index < days; index += 1) {
    const previous = navs[index - 1]!;
    const current = navs[index]!;
    if (previous.nav <= 0) continue;
    observedReturns += 1;
    if (current.nav / previous.nav - 1 > 0) upDays += 1;
  }
  const dailyWinRate = observedReturns >= 2 ? upDays / observedReturns : null;

  // Turnover = daily filled notional / that day's NAV, averaged over NAV days.
  // Fills on days without a NAV row cannot be attributed, so they are ignored
  // (the repository only stores fills for accounts whose series is being read).
  const notionalByDate = new Map<string, number>();
  for (const fill of fills) {
    if (!Number.isFinite(fill.notional)) continue;
    notionalByDate.set(fill.date, (notionalByDate.get(fill.date) ?? 0) + fill.notional);
  }
  let turnoverSum = 0;
  let turnoverDays = 0;
  for (const point of navs) {
    if (point.nav <= 0) continue;
    turnoverDays += 1;
    turnoverSum += (notionalByDate.get(point.date) ?? 0) / point.nav;
  }
  const averageTurnover = turnoverDays > 0 ? turnoverSum / turnoverDays : null;

  const backtestDeviation =
    backtest && Number.isFinite(backtest.cumulativeReturn) && cumulativeReturn !== null
      ? Math.abs(cumulativeReturn - backtest.cumulativeReturn)
      : null;

  return {
    days,
    cumulativeReturn,
    maxDrawdown: Number.isFinite(maxDrawdownMagnitude) ? maxDrawdownMagnitude : null,
    dailyWinRate,
    averageTurnover,
    backtestDeviation,
  };
}

const pct = (value: number): string => `${(value * 100).toFixed(2)}%`;

/**
 * Evaluates one paper/small-capital gate from observed evidence.
 *
 * Pure: no clock, no I/O, same inputs → same result. `navSeries` is sorted and
 * de-duplicated by date internally, so callers may pass a repository page in any
 * order. A `pending` verdict means the observation window is shorter than
 * `minDays`; everything else is judged against the merged rules.
 */
export function evaluatePaperGate(input: EvaluatePaperGateInput): PaperGateResult {
  const gate: PaperGateMode = input.gate === "small_capital" ? "small_capital" : "paper";
  const defaults =
    gate === "small_capital" ? DEFAULT_SMALL_CAPITAL_GATE_RULES : DEFAULT_PAPER_GATE_RULES;
  const rules: PaperGateRules = { ...defaults, ...input.rules };

  const navs = normaliseNav(input.navSeries);
  const metrics = computeMetrics(navs, input.fills, input.backtest);
  const fillCount = input.fills.length;
  const cumulativeReturn = metrics.cumulativeReturn ?? 0;
  const maxDrawdownValue = metrics.maxDrawdown ?? 0;

  const checks: PaperGateCheck[] = [
    {
      label: "模拟盘交易日",
      value: metrics.days,
      threshold: rules.minDays,
      passed: metrics.days >= rules.minDays,
      unit: "days",
    },
    {
      label: "累计收益",
      value: cumulativeReturn,
      threshold: rules.minCumulativeReturn,
      passed: metrics.cumulativeReturn !== null && cumulativeReturn > rules.minCumulativeReturn,
      unit: "percent",
    },
    {
      label: "最大回撤",
      value: maxDrawdownValue,
      threshold: rules.maxDrawdown,
      passed: metrics.maxDrawdown !== null && maxDrawdownValue <= rules.maxDrawdown,
      unit: "percent",
    },
    {
      label: "成交记录",
      value: fillCount,
      threshold: rules.requireFills ? 1 : 0,
      passed: rules.requireFills ? fillCount > 0 : true,
      unit: "count",
    },
  ];

  // Not enough history yet: the book has not been disproven, only untested.
  if (metrics.days < rules.minDays) {
    return {
      gate,
      status: "pending",
      metrics,
      checks,
      reasons: [
        `模拟盘仅有 ${metrics.days} 个交易日，未达到 ${rules.minDays} 个交易日；数据不足，闸门保持 pending，待补齐后复核。`,
      ],
    };
  }

  const reasons: string[] = [];
  if (!checks[1]!.passed) {
    reasons.push(
      `累计收益 ${pct(cumulativeReturn)} 未超过 ${pct(rules.minCumulativeReturn)}，模拟盘没有证明正收益。`,
    );
  }
  if (!checks[2]!.passed) {
    reasons.push(`最大回撤 ${pct(maxDrawdownValue)} 超过 ${pct(rules.maxDrawdown)} 的上限。`);
  }
  if (!checks[3]!.passed) {
    reasons.push("没有任何成交记录，无法证明执行摩擦在可接受范围内。");
  }

  if (reasons.length > 0) {
    return { gate, status: "failed", metrics, checks, reasons };
  }

  return {
    gate,
    status: "passed",
    metrics,
    checks,
    reasons: [],
  };
}
