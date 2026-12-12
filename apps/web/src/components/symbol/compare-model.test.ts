import type { Candle } from "@epoch/core";
import { describe, expect, it } from "vitest";
import {
  addCompareSymbol,
  buildCompareSeries,
  COMPARE_MAX_SYMBOLS,
  compareColorIndex,
  normalizeCandles,
  normalizeSymbolInput,
  removeCompareSymbol,
} from "./compare-model";

function candle(time: string, close: number): Candle {
  return { time: `${time}T00:00:00.000Z`, open: close, high: close, low: close, close, volume: 1 };
}

describe("normalizeSymbolInput", () => {
  it("infers the exchange from the A-share code prefix", () => {
    expect(normalizeSymbolInput("600519")).toBe("600519.SH");
    expect(normalizeSymbolInput("000001")).toBe("000001.SZ");
    expect(normalizeSymbolInput("300750")).toBe("300750.SZ");
    expect(normalizeSymbolInput("430047")).toBe("430047.BJ");
    expect(normalizeSymbolInput("920000")).toBe("920000.BJ");
  });

  it("upper-cases a suffixed code and keeps other tickers", () => {
    expect(normalizeSymbolInput("600519.sh")).toBe("600519.SH");
    expect(normalizeSymbolInput(" aapl ")).toBe("AAPL");
    expect(normalizeSymbolInput("")).toBeNull();
    expect(normalizeSymbolInput("!!")).toBeNull();
  });
});

describe("normalizeCandles", () => {
  it("normalises each series to its own first close", () => {
    const points = normalizeCandles([
      candle("2026-01-05", 10),
      candle("2026-01-06", 11),
      candle("2026-01-07", 12),
    ]);
    expect(points.map((point) => point.time)).toEqual(["2026-01-05", "2026-01-06", "2026-01-07"]);
    expect(points[0]?.value).toBe(0);
    expect(points[1]?.value).toBeCloseTo(10, 10);
    expect(points[2]?.value).toBeCloseTo(20, 10);
  });

  it("uses only the trailing window and skips unusable closes", () => {
    const candles = [
      candle("2026-01-01", 0),
      candle("2026-01-02", 10),
      candle("2026-01-03", 20),
      candle("2026-01-04", 30),
    ];
    const points = normalizeCandles(candles, 2);
    expect(points).toEqual([
      { time: "2026-01-03", value: 0 },
      { time: "2026-01-04", value: 50 },
    ]);
  });

  it("builds a series with the base close and the final change", () => {
    const series = buildCompareSeries({
      symbol: "600519.SH",
      candles: [candle("2026-01-05", 100), candle("2026-01-06", 110)],
    });
    expect(series?.symbol).toBe("600519.SH");
    expect(series?.base).toBe(100);
    expect(series?.change).toBeCloseTo(10, 6);
    expect(buildCompareSeries({ symbol: "X", candles: [] })).toBeNull();
  });
});

describe("compare list helpers", () => {
  it("dedupes and enforces the four-symbol budget", () => {
    let list: string[] = [];
    list = addCompareSymbol(list, "600519.SH");
    list = addCompareSymbol(list, "600519.SH");
    expect(list).toEqual(["600519.SH"]);
    list = addCompareSymbol(list, "000001.SZ");
    list = addCompareSymbol(list, "300750.SZ");
    list = addCompareSymbol(list, "601398.SH");
    expect(list).toHaveLength(COMPARE_MAX_SYMBOLS);
    expect(addCompareSymbol(list, "000858.SZ")).toHaveLength(COMPARE_MAX_SYMBOLS);
    expect(removeCompareSymbol(list, "000001.SZ")).toEqual(["600519.SH", "300750.SZ", "601398.SH"]);
  });

  it("keeps the base symbol in colour slot 0", () => {
    expect(compareColorIndex(["A", "B"], "B")).toBe(1);
    expect(compareColorIndex(["A", "B"], "missing")).toBe(0);
  });
});
