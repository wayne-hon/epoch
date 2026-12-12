import type { Candle } from "@epoch/core";
import { describe, expect, it } from "vitest";
import {
  CHIP_BINS,
  CHIP_MIN_BARS,
  type ChipDistribution,
  estimateChips,
  estimateChipsAsOf,
} from "./chips-model";

/**
 * The chip distribution is an estimate, but the arithmetic must still be honest:
 * weights sum to 1, the ranges are ordered, and missing inputs yield no
 * distribution at all instead of a fake one.
 */

function bar(index: number, low: number, high: number, close: number, volume: number): Candle {
  const day = String((index % 28) + 1).padStart(2, "0");
  const month = String(1 + Math.floor(index / 28)).padStart(2, "0");
  return {
    time: `2026-${month}-${day}T00:00:00.000Z`,
    open: close,
    high,
    low,
    close,
    volume,
  };
}

/** A year of flat prices around 10 with a stable volume and a large float. */
function flatMarket(bars = 240): Candle[] {
  return Array.from({ length: bars }, (_, index) =>
    bar(index, 9.8, 10.2, 10 + Math.sin(index / 5) * 0.05, 1_000_000),
  );
}

function expectValidEstimate(estimate: ChipDistribution | null) {
  expect(estimate).not.toBeNull();
  if (!estimate) return;
  const total = estimate.bins.reduce((sum, bin) => sum + bin.weight, 0);
  expect(total).toBeCloseTo(1, 6);
  expect(estimate.cost70.low).toBeLessThanOrEqual(estimate.cost70.high);
  expect(estimate.cost90.low).toBeLessThanOrEqual(estimate.cost90.high);
  expect(estimate.cost90.low).toBeLessThanOrEqual(estimate.cost70.low);
  expect(estimate.cost90.high).toBeGreaterThanOrEqual(estimate.cost70.high);
  expect(estimate.peakPrice).toBeGreaterThanOrEqual(estimate.min);
  expect(estimate.peakPrice).toBeLessThanOrEqual(estimate.max);
  expect(estimate.profitRatio).toBeGreaterThanOrEqual(0);
  expect(estimate.profitRatio).toBeLessThanOrEqual(1);
  expect(estimate.bins).toHaveLength(CHIP_BINS);
}

describe("estimateChips", () => {
  it("returns a normalised distribution for a usable window", () => {
    const estimate = estimateChips({
      candles: flatMarket(),
      floatShares: 1_000_000_000,
      currentPrice: 10.1,
    });
    expectValidEstimate(estimate);
    expect(estimate?.window).toBe(240);
    expect(estimate?.currentPrice).toBe(10.1);
  });

  it("refuses to estimate without a free-float share count", () => {
    expect(estimateChips({ candles: flatMarket(), floatShares: null })).toBeNull();
    expect(estimateChips({ candles: flatMarket(), floatShares: 0 })).toBeNull();
  });

  it("refuses a window that is too short to be a distribution", () => {
    const short = flatMarket(CHIP_MIN_BARS - 1);
    expect(estimateChips({ candles: short, floatShares: 1_000_000_000 })).toBeNull();
  });

  it("computes the profitable share against the current price", () => {
    const candles = flatMarket();
    const above = estimateChips({ candles, floatShares: 1_000_000_000, currentPrice: 1_000 });
    const below = estimateChips({ candles, floatShares: 1_000_000_000, currentPrice: 1 });
    expect(above?.profitRatio).toBeCloseTo(1, 6);
    expect(below?.profitRatio).toBeCloseTo(0, 6);
  });

  it("caps the window at the requested number of bars", () => {
    const estimate = estimateChips({
      candles: flatMarket(300),
      floatShares: 1_000_000_000,
      window: 120,
    });
    expect(estimate?.window).toBe(120);
  });

  it("reports average cost, concentration and underwater share", () => {
    const estimate = estimateChips({ candles: flatMarket(), floatShares: 100_000_000 });
    expectValidEstimate(estimate);
    if (!estimate) return;
    // A flat market keeps the average cost near the price band.
    expect(estimate.averageCost).toBeGreaterThan(9.7);
    expect(estimate.averageCost).toBeLessThan(10.3);
    // The two shares partition the float.
    expect(estimate.profitRatio + estimate.aboveRatio).toBeCloseTo(1, 6);
    // 集中度 is (H−L)/(H+L): a flat market is a tight band, so well under 10%.
    expect(estimate.concentration90).toBeGreaterThan(0);
    expect(estimate.concentration90).toBeLessThan(0.1);
    expect(estimate.peakWeight).toBeGreaterThan(0);
    expect(estimate.peakWeight).toBeLessThanOrEqual(1);
  });

  it("peaks at the typical price rather than the range midpoint", () => {
    // One day only would be filtered by the window, so make a run of identical
    // bars that close at the top of their range: the triangle peak must follow
    // the close (typical price), not the midpoint.
    const bars = Array.from({ length: CHIP_MIN_BARS + 5 }, (_, index) =>
      bar(index, 9, 11, 10.9, 1_000_000),
    );
    const estimate = estimateChips({ candles: bars, floatShares: 100_000_000 });
    expectValidEstimate(estimate);
    if (!estimate) return;
    // (9 + 11 + 10.9) / 3 = 10.30, while the range midpoint would be 10.00.\n    expect(estimate.peakPrice).toBeGreaterThan(10.15);
  });

  it("keeps older cost bases alive with a smaller decay factor", () => {
    // A continuous path (+5% step, no >50% break) so the clean-segment trim does
    // not apply: the only difference between the two runs is the decay factor.
    const bars: Candle[] = [
      ...Array.from({ length: 120 }, (_, index) => bar(index, 9.8, 10.2, 10, 1_000_000)),
      ...Array.from({ length: 60 }, (_, index) => bar(index + 120, 10.3, 10.7, 10.5, 1_000_000)),
    ];
    const fast = estimateChips({ candles: bars, floatShares: 50_000_000, decayFactor: 1 });
    const slow = estimateChips({ candles: bars, floatShares: 50_000_000, decayFactor: 0.2 });
    expectValidEstimate(fast);
    expectValidEstimate(slow);
    if (!fast || !slow) return;
    const lowBand = (estimate: ChipDistribution): number =>
      estimate.bins.filter((bin) => bin.price < 10.3).reduce((sum, bin) => sum + bin.weight, 0);
    expect(lowBand(slow)).toBeGreaterThan(lowBand(fast));
  });

  it("a downtrend leaves most chips underwater", () => {
    // 120 sessions sliding from 20 down to 10, then a current price at the low.
    const bars = Array.from({ length: 130 }, (_, index) => {
      const price = 20 - (10 * index) / 129;
      return bar(index, price - 0.2, price + 0.2, price, 1_000_000);
    });
    const estimate = estimateChips({ candles: bars, floatShares: 50_000_000 });
    expectValidEstimate(estimate);
    if (!estimate) return;
    expect(estimate.currentPrice).toBeCloseTo(bar(129, 9.8, 10.2, 10, 1).close, 5);
    // Most float was bought above the last price → underwater share dominates.
    expect(estimate.aboveRatio).toBeGreaterThan(0.6);
    expect(estimate.profitRatio).toBeLessThan(0.4);
    // Average cost must sit above the last price in a downtrend.
    expect(estimate.averageCost).toBeGreaterThan(estimate.currentPrice);
  });

  it("flags impossible one-day moves instead of trusting them", () => {
    // A-share limits are 10/20/30%; a +330% bar is a corrupt row (measured on
    // 002594.SZ, 2026-02-23), and the estimate must say so.
    const bars = Array.from({ length: 60 }, (_, index) => bar(index, 9.8, 10.2, 10, 1_000_000));
    const corrupt = bars.map((candle, index) =>
      index === 40 ? { ...candle, close: 43, high: 43, low: 42.5 } : candle,
    );
    const clean = estimateChips({ candles: bars, floatShares: 100_000_000 });
    const dirty = estimateChips({ candles: corrupt, floatShares: 100_000_000 });
    expectValidEstimate(clean);
    expectValidEstimate(dirty);
    expect(clean?.suspiciousBars).toBe(0);
    expect(dirty?.suspiciousBars).toBeGreaterThan(0);
  });

  it("moves the distribution with the selected day", () => {
    // 120 flat bars at 10, then 60 bars at 20: as-of the last day the average cost
    // sits near 20, as-of the first run it sits near 10.
    const bars = [
      ...Array.from({ length: 120 }, (_, index) => bar(index, 9.8, 10.2, 10, 1_000_000)),
      ...Array.from({ length: 60 }, (_, index) => bar(index + 120, 19.8, 20.2, 20, 1_000_000)),
    ];
    const latest = estimateChipsAsOf({ candles: bars, floatShares: 50_000_000 });
    expect(latest?.date).toBe(bars[bars.length - 1]?.time.slice(0, 10));
    expect(latest?.distribution?.averageCost).toBeGreaterThan(15);

    const early = estimateChipsAsOf({
      candles: bars,
      floatShares: 50_000_000,
      date: bars[110]?.time.slice(0, 10) ?? null,
    });
    expect(early?.distribution?.averageCost).toBeLessThan(11);
    expect(early?.date).toBe(bars[110]?.time.slice(0, 10));
  });

  it("returns the newest bar when the requested date is in the future", () => {
    const bars = Array.from({ length: 40 }, (_, index) => bar(index, 9.8, 10.2, 10, 1_000_000));
    const snapshot = estimateChipsAsOf({
      candles: bars,
      floatShares: 50_000_000,
      date: "2099-01-01",
    });
    expect(snapshot?.date).toBe(bars[bars.length - 1]?.time.slice(0, 10));
  });

  it("has no distribution but still reports the day when history is too short", () => {
    const bars = Array.from({ length: 5 }, (_, index) => bar(index, 9.8, 10.2, 10, 1_000_000));
    const snapshot = estimateChipsAsOf({ candles: bars, floatShares: 50_000_000 });
    expect(snapshot?.date).toBe(bars[bars.length - 1]?.time.slice(0, 10));
    expect(snapshot?.distribution).toBeNull();
  });

  it("returns null without candles", () => {
    expect(estimateChipsAsOf({ candles: [], floatShares: 50_000_000 })).toBeNull();
  });
});
