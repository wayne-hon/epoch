import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAPER_GATE_RULES,
  DEFAULT_SMALL_CAPITAL_GATE_RULES,
  evaluatePaperGate,
  type PaperFillObservation,
  type PaperNavObservation,
} from "./gates-paper";

/** Deterministic trading-day stamps: calendar days are fine for a gate fixture. */
function day(index: number): string {
  return new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10);
}

/** Flat series of `days` observations starting at `startNav`. */
function navSeries(
  days: number,
  options: { startNav?: number; dailyReturn?: number; startDateIndex?: number } = {},
): PaperNavObservation[] {
  const startNav = options.startNav ?? 1_000_000;
  const dailyReturn = options.dailyReturn ?? 0.002;
  const startIndex = options.startDateIndex ?? 0;
  let nav = startNav;
  return Array.from({ length: days }, (_, index) => {
    if (index > 0) nav *= 1 + dailyReturn;
    return { date: day(startIndex + index), nav };
  });
}

function fill(date: string, notional = 50_000): PaperFillObservation {
  return { date, notional };
}

/** One fill per observed day, so turnover is well defined. */
function fillsFor(navs: readonly PaperNavObservation[], notional = 50_000): PaperFillObservation[] {
  return navs.map((point) => fill(point.date, notional));
}

describe("evaluatePaperGate defaults", () => {
  it("mirrors the documented gate thresholds", () => {
    // GATE 02: 3 months of paper trading, positive return, drawdown ≤ 20%.
    expect(DEFAULT_PAPER_GATE_RULES).toEqual({
      minDays: 60,
      minCumulativeReturn: 0,
      maxDrawdown: 0.2,
      requireFills: true,
    });
    // GATE 03: same window, tighter drawdown (≤ 15%).
    expect(DEFAULT_SMALL_CAPITAL_GATE_RULES).toEqual({
      minDays: 60,
      minCumulativeReturn: 0,
      maxDrawdown: 0.15,
      requireFills: true,
    });
  });
});

describe("evaluatePaperGate · pending vs failed", () => {
  it("returns pending (not failed) below 60 trading days, even with good numbers", () => {
    const navs = navSeries(12, { dailyReturn: 0.01 });
    const result = evaluatePaperGate({ navSeries: navs, fills: fillsFor(navs) });

    expect(result.gate).toBe("paper");
    expect(result.status).toBe("pending");
    expect(result.metrics.days).toBe(12);
    expect(result.metrics.cumulativeReturn).toBeGreaterThan(0);
    expect(result.checks.find((check) => check.label === "模拟盘交易日")?.passed).toBe(false);
    expect(result.reasons).toHaveLength(1);
    expect(result.reasons[0]).toContain("12 个交易日");
    expect(result.reasons[0]).toContain("60 个交易日");
  });

  it("returns pending for an empty book (no observations at all)", () => {
    const result = evaluatePaperGate({ navSeries: [], fills: [] });
    expect(result.status).toBe("pending");
    expect(result.metrics).toEqual({
      days: 0,
      cumulativeReturn: null,
      maxDrawdown: null,
      dailyWinRate: null,
      averageTurnover: null,
      backtestDeviation: null,
    });
  });

  it("passes a 60-day positive book with fills and no meaningful drawdown", () => {
    const navs = navSeries(60, { dailyReturn: 0.002 });
    const result = evaluatePaperGate({
      navSeries: navs,
      fills: fillsFor(navs),
      backtest: { cumulativeReturn: 0.1, maxDrawdown: 0.05 },
    });

    expect(result.gate).toBe("paper");
    expect(result.status).toBe("passed");
    expect(result.reasons).toEqual([]);
    expect(result.checks.every((check) => check.passed)).toBe(true);
    expect(result.metrics.days).toBe(60);
    expect(result.metrics.cumulativeReturn).toBeCloseTo(navs[59]!.nav / navs[0]!.nav - 1, 12);
    expect(result.metrics.dailyWinRate).toBe(1);
    expect(result.metrics.averageTurnover).toBeGreaterThan(0);
    // |realised − backtest| is reported as a metric, not a hard rule.
    expect(result.metrics.backtestDeviation).toBeCloseTo(
      Math.abs(result.metrics.cumulativeReturn! - 0.1),
      12,
    );
  });

  it("fails when the max drawdown breaches the 20% paper limit", () => {
    // 30 days up, then a 30% crash, then flat: enough days, unambiguously bad.
    const navs = navSeries(30, { dailyReturn: 0.002 });
    const peak = navs[navs.length - 1]!.nav;
    const crashed = peak * 0.7;
    for (let index = 30; index < 60; index += 1) {
      navs.push({ date: day(index), nav: index === 30 ? crashed : crashed * (1 + 0.0001 * index) });
    }
    const result = evaluatePaperGate({ navSeries: navs, fills: fillsFor(navs) });

    expect(result.status).toBe("failed");
    expect(result.metrics.maxDrawdown).toBeCloseTo(0.3, 6);
    const check = result.checks.find((entry) => entry.label === "最大回撤");
    expect(check?.passed).toBe(false);
    expect(check?.threshold).toBe(0.2);
    expect(result.reasons.join(" ")).toContain("最大回撤");
  });

  it("fails a 60-day book with no fills (execution friction cannot be proven)", () => {
    const navs = navSeries(60, { dailyReturn: 0.002 });
    const result = evaluatePaperGate({ navSeries: navs, fills: [] });

    expect(result.status).toBe("failed");
    const check = result.checks.find((entry) => entry.label === "成交记录");
    expect(check?.passed).toBe(false);
    expect(check?.value).toBe(0);
    expect(result.reasons.join(" ")).toContain("成交记录");
  });

  it("fails when cumulative return is not positive", () => {
    const navs = navSeries(60, { dailyReturn: -0.001 });
    const result = evaluatePaperGate({ navSeries: navs, fills: fillsFor(navs) });

    expect(result.status).toBe("failed");
    expect(result.metrics.cumulativeReturn).toBeLessThan(0);
    expect(result.reasons.join(" ")).toContain("累计收益");
  });
});

describe("evaluatePaperGate · GATE 03 small capital", () => {
  it("uses the tighter 15% drawdown limit and reports gate: small_capital", () => {
    // 18% drawdown with the final NAV still above the starting capital:
    // acceptable for GATE 02, a breach for GATE 03.
    const navs = navSeries(60, { dailyReturn: 0.004 });
    const peak = navs[navs.length - 1]!.nav;
    for (let index = 60; index < 120; index += 1) {
      navs.push({ date: day(index), nav: peak * 0.82 });
    }
    const fills = fillsFor(navs);

    const paper = evaluatePaperGate({ navSeries: navs, fills });
    expect(paper.gate).toBe("paper");
    expect(paper.metrics.maxDrawdown).toBeCloseTo(0.18, 6);
    expect(paper.status).toBe("passed");

    const small = evaluatePaperGate({ navSeries: navs, fills, gate: "small_capital" });
    expect(small.gate).toBe("small_capital");
    expect(small.status).toBe("failed");
    const check = small.checks.find((entry) => entry.label === "最大回撤");
    expect(check?.threshold).toBe(0.15);
    expect(check?.passed).toBe(false);
  });

  it("accepts rule overrides without changing the gate identity", () => {
    const navs = navSeries(30, { dailyReturn: 0.002 });
    const result = evaluatePaperGate({
      navSeries: navs,
      fills: fillsFor(navs),
      gate: "small_capital",
      rules: { minDays: 20, maxDrawdown: 0.5 },
    });

    expect(result.gate).toBe("small_capital");
    expect(result.status).toBe("passed");
    expect(result.checks.find((entry) => entry.label === "模拟盘交易日")?.threshold).toBe(20);
  });
});

describe("evaluatePaperGate · series hygiene", () => {
  it("sorts an unsorted series and keeps the last write of a duplicated day", () => {
    const navs = navSeries(60, { dailyReturn: 0.002 });
    const duplicated = [...navs].reverse();
    // Re-submit the last day with a corrected (higher) close: the later write
    // must win, so the reported cumulative return moves with it.
    const lastDay = navs[navs.length - 1]!;
    duplicated.push({ date: lastDay.date, nav: lastDay.nav * 1.1 });

    const result = evaluatePaperGate({ navSeries: duplicated, fills: fillsFor(navs) });

    expect(result.status).toBe("passed");
    expect(result.metrics.days).toBe(60);
    const clean = evaluatePaperGate({ navSeries: navs, fills: fillsFor(navs) });
    expect(result.metrics.cumulativeReturn).toBeGreaterThan(clean.metrics.cumulativeReturn!);
  });

  it("computes turnover from net notional over NAV and leaves it null without NAV", () => {
    const navs = navSeries(60, { dailyReturn: 0 });
    const fills = fillsFor(navs, 100_000);
    const result = evaluatePaperGate({ navSeries: navs, fills });

    // Every day trades 100k on 1m NAV → 10% daily turnover.
    expect(result.metrics.averageTurnover).toBeCloseTo(0.1, 12);

    const noNav = evaluatePaperGate({ navSeries: [], fills });
    expect(noNav.metrics.averageTurnover).toBeNull();
  });

  it("reports a null backtest deviation when no backtest is supplied", () => {
    const navs = navSeries(60);
    const result = evaluatePaperGate({ navSeries: navs, fills: fillsFor(navs) });
    expect(result.metrics.backtestDeviation).toBeNull();
  });
});
