import { describe, expect, it } from "vitest";
import {
  alphaDecay,
  backtestLiveDrift,
  brinsonAttribution,
  DEFAULT_ALPHA_DECAY_THRESHOLDS,
} from "./attribution";

describe("brinsonAttribution", () => {
  const segments = [
    {
      name: "tech",
      portfolioWeight: 0.6,
      benchmarkWeight: 0.5,
      portfolioReturn: 0.1,
      benchmarkReturn: 0.06,
    },
    {
      name: "bank",
      portfolioWeight: 0.4,
      benchmarkWeight: 0.5,
      portfolioReturn: 0.02,
      benchmarkReturn: 0.04,
    },
  ];

  it("decomposes active return into allocation, selection and interaction", () => {
    const result = brinsonAttribution({
      segments,
      portfolio: segments,
      benchmark: segments,
    });

    expect(result.portfolioReturn).toBeCloseTo(0.068, 12);
    expect(result.benchmarkReturn).toBeCloseTo(0.05, 12);
    expect(result.activeReturn).toBeCloseTo(0.018, 12);
    expect(result.allocation).toBeCloseTo(0.002, 12);
    expect(result.selection).toBeCloseTo(0.01, 12);
    expect(result.interaction).toBeCloseTo(0.006, 12);
    expect(result.residual).toBeCloseTo(0, 12);
    expect(result.consistent).toBe(true);
    expect(result.contributions).toHaveLength(2);
    expect(result.warnings).toEqual([]);
  });

  it("flags weights that do not sum to one but keeps the identity exact", () => {
    const result = brinsonAttribution({
      segments: [
        {
          name: "tech",
          portfolioWeight: 0.7,
          benchmarkWeight: 0.6,
          portfolioReturn: 0.05,
          benchmarkReturn: 0.04,
        },
      ],
      portfolio: [],
      benchmark: [],
    });

    expect(result.consistent).toBe(true);
    expect(result.warnings.join(" ")).toContain("组合权重合计");
    expect(result.warnings.join(" ")).toContain("基准权重合计");
  });

  it("throws on non-finite inputs", () => {
    expect(() =>
      brinsonAttribution({
        segments: [
          {
            name: "tech",
            portfolioWeight: Number.NaN,
            benchmarkWeight: 0.5,
            portfolioReturn: 0.1,
            benchmarkReturn: 0.06,
          },
        ],
        portfolio: [],
        benchmark: [],
      }),
    ).toThrow(RangeError);
  });
});

describe("alphaDecay", () => {
  const flat = Array.from({ length: 59 }, () => 1);
  const withLast = (last: number) => [...flat, last];

  it("uses the playbook defaults: 60-day window, 50% decay, 30% halt", () => {
    expect(DEFAULT_ALPHA_DECAY_THRESHOLDS).toEqual({ window: 60, decayRatio: 0.5, haltRatio: 0.3 });
  });

  it("classifies ok / decay / halt against the trailing peak", () => {
    const healthy = alphaDecay({ rollingSharpe: withLast(0.8) });
    expect(healthy.status).toBe("ok");
    expect(healthy.action).toBe("keep");
    expect(healthy.ratio).toBeCloseTo(0.8, 12);

    const decaying = alphaDecay({ rollingSharpe: withLast(0.4) });
    expect(decaying.status).toBe("decay");
    expect(decaying.action).toBe("deweight");
    expect(decaying.ratio).toBeCloseTo(0.4, 12);

    const halted = alphaDecay({ rollingSharpe: withLast(0.2) });
    expect(halted.status).toBe("halt");
    expect(halted.action).toBe("downgrade");
    expect(halted.reasons.join(" ")).toContain("20.0%");
  });

  it("marks short samples as insufficient instead of calling them healthy", () => {
    const short = alphaDecay({ rollingSharpe: [1, 0.9, 0.4] });
    expect(short.sufficient).toBe(false);
    expect(short.status).toBe("ok");
    expect(short.reasons.join(" ")).toContain("不足以判定");
  });

  it("honours an explicit reference and rejects inconsistent thresholds", () => {
    const custom = alphaDecay({
      rollingSharpe: withLast(0.3),
      referenceSharpe: 1.2,
      thresholds: { decayRatio: 0.4, haltRatio: 0.2 },
    });
    expect(custom.ratio).toBeCloseTo(0.25, 12);
    expect(custom.status).toBe("decay");

    expect(() =>
      alphaDecay({
        rollingSharpe: withLast(0.4),
        thresholds: { decayRatio: 0.2, haltRatio: 0.4 },
      }),
    ).toThrow(RangeError);
  });

  it("treats a non-positive reference with a non-positive current value as halt", () => {
    const negative = alphaDecay({
      rollingSharpe: Array.from({ length: 60 }, () => -0.5),
    });
    expect(negative.status).toBe("halt");
    expect(negative.ratio).toBeNull();
  });
});

describe("backtestLiveDrift", () => {
  it("reconciles all four blocks into a total drift", () => {
    const result = backtestLiveDrift({
      expected: { executionBps: 10, instrumentBps: -5, timingBps: 3, costBps: 8 },
      realized: { executionBps: 15, instrumentBps: -2, timingBps: 1, costBps: 12 },
    });

    expect(result.execution.drift).toBeCloseTo(5, 12);
    expect(result.instrument.drift).toBeCloseTo(3, 12);
    expect(result.timing.drift).toBeCloseTo(-2, 12);
    expect(result.cost.drift).toBeCloseTo(4, 12);
    expect(result.expectedTotalBps).toBeCloseTo(16, 12);
    expect(result.realizedTotalBps).toBeCloseTo(26, 12);
    expect(result.totalBps).toBeCloseTo(10, 12);
    expect(result.missing).toEqual([]);
  });

  it("returns null for the missing block and for the total, never zero", () => {
    const result = backtestLiveDrift({
      expected: { executionBps: 10, instrumentBps: 0, timingBps: 3, costBps: 8 },
      realized: { executionBps: 12, instrumentBps: 1, costBps: 9 },
    });

    expect(result.timing.expected).toBe(3);
    expect(result.timing.realized).toBeNull();
    expect(result.timing.drift).toBeNull();
    expect(result.totalBps).toBeNull();
    expect(result.expectedTotalBps).toBeNull();
    expect(result.missing).toEqual(["timing"]);
    expect(result.reasons.join(" ")).toContain("不按 0 计");
  });

  it("keeps an explicit zero distinct from a missing value", () => {
    const result = backtestLiveDrift({
      expected: { executionBps: 0, instrumentBps: 0, timingBps: 0, costBps: 0 },
      realized: { executionBps: 0, instrumentBps: 0, timingBps: 0, costBps: 0 },
    });

    expect(result.missing).toEqual([]);
    expect(result.totalBps).toBe(0);
    expect(result.execution.drift).toBe(0);
  });

  it("throws on non-finite block values", () => {
    expect(() =>
      backtestLiveDrift({
        expected: { executionBps: Number.NaN },
        realized: { executionBps: 1 },
      }),
    ).toThrow(RangeError);
  });
});
