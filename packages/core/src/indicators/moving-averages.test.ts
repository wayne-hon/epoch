import { describe, expect, it } from "vitest";
import { ema, sma } from "./moving-averages";

const values = [1, 2, 3, 4, 5];

describe("sma", () => {
  it("returns an index-aligned series", () => {
    expect(sma(values, 3)).toEqual([null, null, 2, 3, 4]);
  });

  it("returns all nulls when the window is longer than the series", () => {
    expect(sma([1, 2], 5)).toEqual([null, null]);
  });

  it("handles a window equal to the series length", () => {
    expect(sma(values, 5)).toEqual([null, null, null, null, 3]);
  });

  it("rejects invalid periods", () => {
    expect(() => sma(values, 0)).toThrow(RangeError);
    expect(() => sma(values, 2.5)).toThrow(RangeError);
  });
});

describe("ema", () => {
  it("seeds with the SMA and applies the smoothing factor", () => {
    expect(ema(values, 3)).toEqual([null, null, 2, 3, 4]);
  });

  it("reacts faster than the SMA to a step change", () => {
    const series = [10, 10, 10, 10, 10, 20, 20];
    const smaValue = sma(series, 5).at(-1) as number;
    const emaValue = ema(series, 5).at(-1) as number;
    expect(emaValue).toBeGreaterThan(smaValue);
  });

  it("returns all nulls for short series", () => {
    expect(ema([1], 3)).toEqual([null]);
  });
});
