import { describe, expect, it } from "vitest";
import type { Candle } from "../schemas";
import { annualizedVolatility, atr, maxDrawdown, sharpeRatio } from "./volatility";

const candle = (close: number, high = close + 1, low = close - 1): Candle => ({
  time: "2026-01-01T00:00:00.000Z",
  open: close,
  high,
  low,
  close,
  volume: 1_000,
});

describe("maxDrawdown", () => {
  it("returns the worst peak-to-trough decline", () => {
    expect(maxDrawdown([100, 120, 90, 110])).toBeCloseTo(-0.25);
  });

  it("is zero for a monotonic curve", () => {
    expect(maxDrawdown([100, 101, 102])).toBe(0);
  });

  it("handles empty input", () => {
    expect(maxDrawdown([])).toBe(0);
  });
});

describe("annualizedVolatility", () => {
  it("is zero for a flat series", () => {
    expect(annualizedVolatility(new Array(30).fill(10))).toBe(0);
  });

  it("scales with the dispersion of returns", () => {
    const calm = Array.from({ length: 60 }, (_, i) => 100 * 1.001 ** i);
    const wild = Array.from({ length: 60 }, (_, i) => 100 * (i % 2 === 0 ? 1.02 : 0.98) ** i);
    expect(annualizedVolatility(wild)).toBeGreaterThan(annualizedVolatility(calm));
  });
});

describe("atr", () => {
  it("is null during the warm-up window", () => {
    const candles = Array.from({ length: 20 }, (_, i) => candle(100 + i));
    const series = atr(candles, 14);
    expect(series[12]).toBeNull();
    expect(series[13]).not.toBeNull();
  });

  it("uses the previous close for gaps", () => {
    const candles = [candle(100), candle(110, 112, 108)];
    const series = atr(candles, 2);
    expect(series[1]).toBeCloseTo((2 + 12) / 2);
  });
});

describe("sharpeRatio", () => {
  it("is zero without dispersion", () => {
    expect(sharpeRatio([0.01, 0.01, 0.01])).toBe(0);
  });

  it("is positive for a favourable return stream", () => {
    expect(sharpeRatio([0.01, 0.02, 0.015, 0.005, 0.02])).toBeGreaterThan(0);
  });
});
