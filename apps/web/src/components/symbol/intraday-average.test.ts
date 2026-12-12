import { describe, expect, it } from "vitest";
import { buildIntradayRows } from "./intraday-model";

/**
 * The vendor sometimes prints a running average on the wrong scale
 * (688146.SH: price 178.12, average 1.781). The view layer must drop it rather
 * than let it stretch the chart's price axis down through zero.
 */
describe("buildIntradayRows average scale guard", () => {
  const points = [
    { time: "09:30", price: 178.12, avgPrice: 1.781, volume: 1000 },
    { time: "09:31", price: 170, avgPrice: 1.782, volume: 1000 },
    { time: "09:32", price: 160, avgPrice: 1.783, volume: 1000 },
  ];

  it("never emits an average far off the price's scale", () => {
    const rows = buildIntradayRows(points, 179.76);
    expect(rows).toHaveLength(3);
    // The vendor average is rejected; whatever the fallback produces must stay
    // within 50% of the price, which is what keeps the axis sane.
    for (const row of rows) {
      const value = row.average ?? row.price;
      expect(Math.abs(value / row.price - 1)).toBeLessThan(0.5);
    }
  });

  it("keeps a sane vendor average", () => {
    const sane = [
      { time: "09:30", price: 178.12, avgPrice: 177.9, volume: 1000 },
      { time: "09:31", price: 170, avgPrice: 177.5, volume: 1000 },
    ];
    const rows = buildIntradayRows(sane, 179.76);
    expect(rows[0]?.average).toBe(177.9);
    expect(rows[1]?.average).toBe(177.5);
  });

  it("falls back to amount/volume VWAP when every average is unusable", () => {
    const withAmount = [
      { time: "09:30", price: 178.12, avgPrice: 1.781, volume: 100, amount: 17_800 },
      { time: "09:31", price: 170, avgPrice: 1.782, volume: 100, amount: 17_000 },
    ];
    const rows = buildIntradayRows(withAmount, 179.76);
    // The vendor average is rejected, so the cumulative VWAP takes over.
    expect(rows[0]?.average).toBeCloseTo(178, 0);
    expect(rows[1]?.average).toBeCloseTo(174, 0);
  });
});
