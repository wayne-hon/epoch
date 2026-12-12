import type { Candle } from "@epoch/core";
import { describe, expect, it } from "vitest";
import { canFill, impactBps, resolveCosts, zeroAlphaPanel } from "./costs";
import { validateStrategySet } from "./engine";
import {
  kurtosis,
  maxDrawdown,
  mulberry32,
  normalCdf,
  normalPpf,
  skewness,
  stdev,
} from "./numeric";
import {
  binomial,
  combinatorialPathCount,
  combinatorialPurgedFolds,
  purgedKFold,
  walkForwardFolds,
} from "./splits";
import { deflatedSharpe, probabilityOfBacktestOverfitting } from "./stats";

function makeCandles(length: number, seed = 7, drift = 0.0004): Candle[] {
  const random = mulberry32(seed);
  let price = 20;
  const candles: Candle[] = [];
  const start = Date.UTC(2024, 0, 1);
  for (let index = 0; index < length; index += 1) {
    const shock = (random() - 0.5) * 0.04;
    price = Math.max(1, price * (1 + drift + shock));
    candles.push({
      time: new Date(start + index * 86_400_000).toISOString(),
      open: price * 0.995,
      high: price * 1.01,
      low: price * 0.99,
      close: price,
      volume: 1_000_000,
    });
  }
  return candles;
}

describe("numeric", () => {
  it("computes the normal cdf and its inverse", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 4);
    expect(normalPpf(0.5)).toBeCloseTo(0, 6);
    expect(normalPpf(0.975)).toBeCloseTo(1.959964, 4);
  });

  it("measures dispersion and tail shape", () => {
    expect(stdev([1, 2, 3, 4])).toBeCloseTo(1.2909944, 5);
    expect(skewness([1, 2, 3])).toBeCloseTo(0, 6);
    expect(kurtosis([1, 2, 3, 4, 5, 6, 7, 8])).toBeGreaterThan(1);
    expect(maxDrawdown([100, 120, 60, 90])).toBeCloseTo(-0.5, 6);
  });
});

describe("splits", () => {
  it("keeps walk-forward test blocks contiguous and ending at the last bar", () => {
    const folds = walkForwardFolds(1_000, { folds: 5, embargoBars: 5, horizonBars: 1 });
    // The first block has no training history, so it is dropped rather than
    // silently trained on zero bars.
    expect(folds).toHaveLength(4);
    expect(folds[0]?.testStart).toBe(200);
    expect(folds.at(-1)?.testEnd).toBe(1_000);
    for (const fold of folds) {
      expect(fold.trainEnd).toBeLessThanOrEqual(fold.testStart - 1);
      expect(fold.testEnd).toBeGreaterThan(fold.testStart);
    }
  });

  it("purges and embargoes the boundary", () => {
    const folds = purgedKFold(600, { folds: 6, embargoBars: 3, horizonBars: 2 });
    const first = folds[0];
    expect(first?.trainEnd).toBe(0);
    const second = folds[1];
    expect(second?.trainEnd).toBe(Math.max(0, (second?.testStart ?? 0) - 5));
  });

  it("counts CPCV paths", () => {
    expect(binomial(5, 2)).toBe(10);
    expect(combinatorialPathCount(6, 2)).toBe(5);
    expect(combinatorialPurgedFolds(900, { groups: 6, testGroups: 2, embargoBars: 2 }).length).toBe(
      15,
    );
  });
});

describe("frictions", () => {
  it("blocks buying a limit-up open and selling a limit-down open", () => {
    expect(canFill(10, 11, "buy", 0.1)).toBe(false);
    expect(canFill(10, 10.99, "buy", 0.1)).toBe(true);
    expect(canFill(10, 9, "sell", 0.1)).toBe(false);
    expect(canFill(10, 9.01, "sell", 0.1)).toBe(true);
    expect(canFill(10, 11, "buy", null)).toBe(true);
  });

  it("scales impact with participation", () => {
    const small = impactBps(1_000_000, 100_000_000, 0.02, 0.6);
    const large = impactBps(10_000_000, 100_000_000, 0.02, 0.6);
    expect(large).toBeGreaterThan(small);
    expect(impactBps(1_000, null, 0.02, 0.6)).toBe(0);
  });

  it("defaults to the A-share schedule", () => {
    const costs = resolveCosts();
    expect(costs.stampDutyBps).toBe(5);
    expect(costs.participationCap).toBe(0.1);
  });

  it("builds a zero-alpha surrogate with the same shape", () => {
    const candles = makeCandles(400);
    const surrogate = zeroAlphaPanel(candles, { seed: 42 });
    expect(surrogate).toHaveLength(candles.length);
    expect(surrogate[0]?.time).toBe(candles[0]?.time);
    expect(surrogate.every((candle) => candle.close > 0)).toBe(true);
  });
});

describe("multiple-testing corrections", () => {
  it("penalises more trials", () => {
    const base = {
      srPerPeriod: 0.08,
      observations: 500,
      skew: -0.2,
      kurt: 4,
      srStandardDeviation: 0.05,
    };
    const few = deflatedSharpe({ ...base, trials: 2 });
    const many = deflatedSharpe({ ...base, trials: 500 });
    expect(many).toBeLessThan(few);
  });

  it("detects overfitting when the in-sample winner is noise", () => {
    const random = mulberry32(11);
    const matrix = Array.from({ length: 240 }, () =>
      Array.from({ length: 12 }, () => random() - 0.5),
    );
    const noisy = probabilityOfBacktestOverfitting(matrix, 6);
    expect(noisy.pbo).toBeGreaterThan(0.4);

    const persistent = Array.from({ length: 240 }, (_, row) =>
      Array.from({ length: 12 }, (_, column) => (column === 0 ? 0.02 : 0.001) + (row % 3) * 0.0001),
    );
    const stable = probabilityOfBacktestOverfitting(persistent, 6);
    expect(stable.pbo).toBe(0);
  });
});

describe("validateStrategySet", () => {
  const candles = makeCandles(900);
  const variants = [
    { fast: 5, slow: 20 },
    { fast: 10, slow: 30 },
    { fast: 20, slow: 60 },
    { fast: 20, slow: 50 },
  ];

  it("produces folds, statistics, gates and a score", () => {
    const report = validateStrategySet({
      candles,
      variants,
      folds: 5,
      embargoBars: 3,
      capital: 1_000_000,
      lotSize: 100,
      priceLimitPct: 0.1,
      seed: 99,
    });

    expect(report.folds.length).toBeGreaterThanOrEqual(4);
    expect(report.variants).toHaveLength(4);
    expect(report.selected.returns.length).toBeGreaterThan(100);
    expect(report.statistics.observations).toBeGreaterThan(100);
    expect(report.statistics.trials).toBe(4);
    expect(report.statistics.legs).toBe(1);
    expect(report.statistics.dsr).toBeGreaterThanOrEqual(0);
    expect(report.statistics.dsr).toBeLessThanOrEqual(1);
    expect(report.statistics.pbo).toBeGreaterThanOrEqual(0);
    expect(report.manufacturing.enabled).toBe(true);
    expect(Number.isFinite(report.manufacturing.manufacturedSharpe)).toBe(true);
    expect(report.gates.map((gate) => gate.id)).toEqual(["code", "paper", "small_capital"]);
    expect(report.gates[1]?.status).toBe("pending");
    expect(Number.isFinite(report.score.total)).toBe(true);
    expect(report.kEffective).toBeGreaterThan(2);
    expect(report.notes.length).toBeGreaterThan(0);
  });

  it("rejects history that is too short", () => {
    expect(() => validateStrategySet({ candles: candles.slice(0, 100), variants })).toThrow(
      /at least/i,
    );
  });

  it("requires slow > fast", () => {
    expect(() =>
      validateStrategySet({ candles, variants: [{ fast: 30, slow: 20 }], calibrate: false }),
    ).toThrow(/slow > fast/i);
  });

  it("skips manufacturing when calibrate is false", () => {
    const report = validateStrategySet({ candles, variants, calibrate: false });
    expect(report.manufacturing.enabled).toBe(false);
    expect(report.manufacturing.manufacturedSharpe).toBe(0);
  });
});

describe("data quality (PIT) degradation", () => {
  const candles = makeCandles(900);
  const variants = [
    { fast: 5, slow: 20 },
    { fast: 10, slow: 30 },
    { fast: 20, slow: 60 },
  ];
  const baseOptions = { candles, variants, folds: 5, embargoBars: 3, calibrate: false, seed: 99 };

  const pitCheck = (report: ReturnType<typeof validateStrategySet>) =>
    report.gates[0]?.checks.find((check) => check.label === "数据 PIT");

  it("keeps a point-in-time source undegraded and leaves GATE 01 driven by statistics", () => {
    const report = validateStrategySet({
      ...baseOptions,
      dataQuality: {
        source: "synthetic",
        pointInTime: true,
        delayMinutes: 0,
        asOf: "2026-12-01T00:00:00.000Z",
      },
    });

    expect(report.dataQuality).toEqual({
      source: "synthetic",
      pointInTime: true,
      delayMinutes: 0,
      asOf: "2026-12-01T00:00:00.000Z",
      degraded: false,
      warnings: [],
    });
    expect(pitCheck(report)?.passed).toBe(true);

    // The capability check must not change GATE 01 beyond itself: the status is
    // still exactly the conjunction of the statistical checks.
    const code = report.gates[0]!;
    const statisticalPassed = code.checks
      .filter((check) => check.label !== "数据 PIT")
      .every((check) => check.passed);
    expect(code.status).toBe(statisticalPassed ? "passed" : "failed");
  });

  it("degrades a non-PIT source and forces GATE 01 to fail with a PIT reason", () => {
    const report = validateStrategySet({
      ...baseOptions,
      dataQuality: { source: "tushare", pointInTime: false, delayMinutes: 0 },
    });

    expect(report.dataQuality.degraded).toBe(true);
    expect(report.dataQuality.pointInTime).toBe(false);
    expect(report.dataQuality.warnings.length).toBeGreaterThan(0);
    expect(report.dataQuality.warnings.join(" ")).toContain("数据源非 PIT");

    const code = report.gates[0]!;
    expect(code.status).toBe("failed");
    expect(code.reason).toContain("PIT");
    expect(pitCheck(report)?.passed).toBe(false);
    expect(report.notes.join(" ")).toContain("数据源非 PIT");
  });

  it("localizes the engine's generic data-quality warnings to English on request", () => {
    const english = validateStrategySet({
      ...baseOptions,
      dataQuality: {
        source: "tushare",
        pointInTime: false,
        delayMinutes: 15,
        locale: "en",
      },
    });
    const warnings = english.dataQuality.warnings.join(" ");
    expect(warnings).toContain("not point-in-time");
    expect(warnings).toContain("15-minute delay");
    expect(warnings).not.toMatch(/[\u4e00-\u9fff]/);

    // The default stays Chinese, byte-identical to the pre-locale contract.
    const chinese = validateStrategySet({
      ...baseOptions,
      dataQuality: { source: "tushare", pointInTime: false, delayMinutes: 0 },
    });
    expect(chinese.dataQuality.warnings.join(" ")).toContain("数据源非 PIT");
    expect(chinese.dataQuality.warnings.join(" ")).not.toContain("not point-in-time");
  });

  it("does not alter the statistical checks when the source is not PIT", () => {
    const pit = validateStrategySet({
      ...baseOptions,
      dataQuality: { source: "synthetic", pointInTime: true, delayMinutes: 0 },
    });
    const nonPit = validateStrategySet({
      ...baseOptions,
      dataQuality: { source: "tushare", pointInTime: false, delayMinutes: 0 },
    });

    const statistical = (report: typeof pit) =>
      report.gates[0]!.checks.filter((check) => check.label !== "数据 PIT").map((check) => ({
        label: check.label,
        value: check.value,
        passed: check.passed,
      }));

    expect(statistical(nonPit)).toEqual(statistical(pit));
  });

  it("only warns about a publishing delay instead of failing the gate", () => {
    const delayed = validateStrategySet({
      ...baseOptions,
      dataQuality: { source: "synthetic", pointInTime: true, delayMinutes: 15 },
    });
    const undelayed = validateStrategySet({
      ...baseOptions,
      dataQuality: { source: "synthetic", pointInTime: true, delayMinutes: 0 },
    });

    expect(delayed.dataQuality).toMatchObject({
      pointInTime: true,
      degraded: false,
      delayMinutes: 15,
    });
    expect(delayed.dataQuality.warnings).toHaveLength(1);
    expect(delayed.dataQuality.warnings[0]).toContain("15 分钟延迟");
    expect(delayed.dataQuality.warnings[0]).toContain("重算");
    expect(pitCheck(delayed)?.passed).toBe(true);
    expect(delayed.gates[0]?.status).toBe(undelayed.gates[0]?.status);
  });

  it("fails closed when no data-quality declaration is supplied", () => {
    const report = validateStrategySet(baseOptions);

    expect(report.dataQuality).toMatchObject({
      source: "unknown",
      pointInTime: false,
      asOf: null,
      degraded: true,
    });
    expect(report.dataQuality.warnings.join(" ")).toContain("fail-closed");
    expect(pitCheck(report)?.passed).toBe(false);
    expect(report.gates[0]?.status).toBe("failed");
  });
});
