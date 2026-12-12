import { describe, expect, it } from "vitest";
import { bollinger, macd, rsi } from "./oscillators";

describe("rsi", () => {
  it("is 100 for a monotonically rising series", () => {
    const values = Array.from({ length: 30 }, (_, index) => 100 + index);
    expect(rsi(values, 14).at(-1)).toBe(100);
  });

  it("is 0 for a monotonically falling series", () => {
    const values = Array.from({ length: 30 }, (_, index) => 100 - index);
    expect(rsi(values, 14).at(-1)).toBe(0);
  });

  it("is 50 for a flat series", () => {
    const values = new Array(30).fill(42);
    expect(rsi(values, 14).at(-1)).toBe(50);
  });

  it("stays within bounds and is null before the warm-up period", () => {
    const values = Array.from({ length: 60 }, (_, index) => 100 + Math.sin(index / 3) * 8);
    const series = rsi(values, 14);
    expect(series.slice(0, 14).every((value) => value === null)).toBe(true);
    for (const value of series) {
      if (value == null) continue;
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
  });
});

describe("bollinger", () => {
  it("collapses onto a constant series", () => {
    const values = new Array(20).fill(10);
    const bands = bollinger(values, 20, 2);
    expect(bands.middle.at(-1)).toBe(10);
    expect(bands.upper.at(-1)).toBe(10);
    expect(bands.lower.at(-1)).toBe(10);
  });

  it("keeps the upper band above the lower band", () => {
    const values = Array.from({ length: 40 }, (_, index) => 100 + (index % 7) * 3);
    const bands = bollinger(values, 20, 2);
    const upper = bands.upper.at(-1) as number;
    const lower = bands.lower.at(-1) as number;
    expect(upper).toBeGreaterThan(lower);
  });
});

describe("macd", () => {
  it("aligns the signal line with the input series", () => {
    const values = Array.from({ length: 120 }, (_, index) => 100 + index * 0.5);
    const result = macd(values, 12, 26, 9);
    expect(result.macd).toHaveLength(values.length);
    expect(result.signal).toHaveLength(values.length);
    expect(result.macd[24]).toBeNull();
    expect(result.macd[25]).not.toBeNull();
    expect(result.signal[32]).toBeNull();
    expect(result.signal[33]).not.toBeNull();
    expect(result.histogram.at(-1)).not.toBeNull();
  });

  it("is positive while the trend is up", () => {
    const values = Array.from({ length: 120 }, (_, index) => 50 + index);
    expect(macd(values).macd.at(-1)).toBeGreaterThan(0);
  });

  it("rejects inverted periods", () => {
    expect(() => macd([1, 2, 3], 26, 12)).toThrow(RangeError);
  });
});
