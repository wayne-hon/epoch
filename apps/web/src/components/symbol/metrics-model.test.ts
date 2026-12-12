import type { Candle } from "@epoch/core";
import { describe, expect, it } from "vitest";
import {
  beijingDate,
  buildSymbolMetrics,
  deriveVolumeRatio,
  elapsedTradingMinutes,
  inferEps,
  inferShares,
  metricByKey,
  priorVolumes,
  quoteElapsedMinutes,
} from "./metrics-model";

/**
 * The panel's rules are: real sources only, provenance attached to every number,
 * and explicit inference for derived quantities. These tests pin those rules.
 */

const NOW = new Date("2026-12-07T02:00:00.000Z"); // Monday 10:00 Asia/Shanghai
const QUOTE_TIMESTAMP = "2026-12-04T07:35:03.000Z"; // Friday 15:35, completed session

function daily(time: string, close: number, volume: number): Candle {
  return { time: `${time}T00:00:00.000Z`, open: close, high: close, low: close, close, volume };
}

const CANDLES: Candle[] = [
  daily("2026-11-27", 10, 5_000_000),
  daily("2026-11-30", 10, 5_200_000),
  daily("2026-12-01", 10, 4_800_000),
  daily("2026-12-02", 10, 5_000_000),
  daily("2026-12-03", 10, 5_000_000),
];

const QUOTE = {
  price: 1513,
  prevClose: 1485,
  open: 1489.88,
  high: 1518.51,
  low: 1472.8,
  volume: 5_751_546,
  amount: 8_658_151_399,
  timestamp: QUOTE_TIMESTAMP,
};

const STATS = {
  marketCap: 1_891_373_462_313,
  floatMarketCap: 1_891_373_462_313,
  pe: 22,
  pb: 6.97,
  turnoverRate: 0.0046,
  amplitude: 0.0308,
  marketCapSource: "vendor" as const,
};

describe("inferShares / inferEps", () => {
  it("divides a vendor market cap by the last price", () => {
    const cap = 1_891_373_462_313;
    expect(inferShares(cap, 1513)).toBe(cap / 1513);
    expect(inferShares(null, 1513)).toBeNull();
    expect(inferShares(100, 0)).toBeNull();
  });

  it("derives TTM EPS from the price and the vendor P/E", () => {
    expect(inferEps(1513, 22)).toBeCloseTo(68.7727, 3);
    expect(inferEps(1513, 0)).toBeNull();
    expect(inferEps(1513, null)).toBeNull();
  });
});

describe("session clock helpers", () => {
  it("maps a wall clock to elapsed trading minutes", () => {
    expect(elapsedTradingMinutes(9 * 60)).toBe(0);
    expect(elapsedTradingMinutes(9 * 60 + 30)).toBe(0);
    expect(elapsedTradingMinutes(10 * 60)).toBe(30);
    expect(elapsedTradingMinutes(11 * 60 + 30)).toBe(120);
    expect(elapsedTradingMinutes(12 * 60)).toBe(120);
    expect(elapsedTradingMinutes(13 * 60 + 30)).toBe(150);
    expect(elapsedTradingMinutes(15 * 60)).toBe(240);
    expect(elapsedTradingMinutes(16 * 60)).toBe(240);
  });

  it("treats a previous-session quote as a completed day", () => {
    expect(quoteElapsedMinutes(QUOTE_TIMESTAMP, NOW)).toBe(240);
  });

  it("measures a same-session quote by its print clock", () => {
    const stamp = new Date("2026-12-07T02:10:00.000Z"); // 10:10 Beijing
    expect(quoteElapsedMinutes(stamp, NOW)).toBe(40);
    expect(beijingDate(stamp)).toBe("2026-12-07");
  });
});

describe("deriveVolumeRatio", () => {
  const prior = [100, 100, 100, 100, 100];

  it("normalises today's volume by the elapsed session share", () => {
    expect(deriveVolumeRatio({ todayVolume: 200, priorVolumes: prior, elapsedMinutes: 240 })).toBe(
      2,
    );
    expect(deriveVolumeRatio({ todayVolume: 200, priorVolumes: prior, elapsedMinutes: 120 })).toBe(
      4,
    );
  });

  it("refuses to invent a ratio without five prior sessions", () => {
    expect(
      deriveVolumeRatio({ todayVolume: 200, priorVolumes: [100], elapsedMinutes: 240 }),
    ).toBeNull();
    expect(
      deriveVolumeRatio({ todayVolume: null, priorVolumes: prior, elapsedMinutes: 240 }),
    ).toBeNull();
  });

  it("hides the ratio in the first minutes of a session", () => {
    expect(
      deriveVolumeRatio({ todayVolume: 200, priorVolumes: prior, elapsedMinutes: 2 }),
    ).toBeNull();
    expect(
      deriveVolumeRatio({ todayVolume: 200, priorVolumes: prior, elapsedMinutes: null }),
    ).toBeNull();
  });
});

describe("priorVolumes", () => {
  it("takes the five positive sessions strictly before the quote's trade date", () => {
    // Newest first: the ratio averages them, so only the prefix matters.
    const volumes = priorVolumes(CANDLES, "2026-12-04");
    expect(volumes).toEqual([5_000_000, 5_000_000, 4_800_000, 5_200_000, 5_000_000]);
  });

  it("excludes today's bar when the store already holds it", () => {
    const withToday = [...CANDLES, daily("2026-12-04", 12, 9_999_999)];
    expect(priorVolumes(withToday, "2026-12-04")).not.toContain(9_999_999);
  });
});

describe("buildSymbolMetrics", () => {
  it("surfaces vendor valuation fields with their provenance", () => {
    const rows = buildSymbolMetrics({
      quote: QUOTE,
      stats: STATS,
      history: { lastClose: 1485, high52w: 2600, low52w: 1150, changeYtd: 0.12 },
      detail: { sharesOutstanding: 1_256_197_800 },
      candles: CANDLES,
      now: NOW,
    });

    expect(metricByKey(rows, "peDynamic")).toMatchObject({ value: 22, source: "vendor" });
    // Static P/E has no feed: the row is present but explicitly empty.
    expect(metricByKey(rows, "peStatic")).toMatchObject({ value: null, source: "none" });
    expect(metricByKey(rows, "pb")).toMatchObject({ value: 6.97, source: "vendor" });
    expect(metricByKey(rows, "turnoverRate")).toMatchObject({ value: 0.0046, source: "vendor" });
    expect(metricByKey(rows, "amplitude")).toMatchObject({ value: 0.0308, source: "vendor" });
    expect(metricByKey(rows, "marketCap")).toMatchObject({
      value: 1_891_373_462_313,
      source: "vendor",
    });
    expect(metricByKey(rows, "floatMarketCap")?.source).toBe("vendor");
    expect(metricByKey(rows, "dividendYield")).toMatchObject({ value: null, source: "none" });
    expect(metricByKey(rows, "volumeRatio")).toMatchObject({ source: "derived" });
    expect(metricByKey(rows, "volumeRatio")?.value).toBeCloseTo(1.1503, 3);
    expect(metricByKey(rows, "eps")).toMatchObject({ source: "derived" });
    expect(metricByKey(rows, "eps")?.value).toBeCloseTo(1513 / 22, 6);
    expect(metricByKey(rows, "ytd")).toMatchObject({
      value: 0.12,
      source: "candles",
      toneBySign: true,
    });
  });

  it("uses the instrument's real share count and infers only the float", () => {
    const rows = buildSymbolMetrics({
      quote: QUOTE,
      stats: STATS,
      detail: { sharesOutstanding: 1_256_197_800 },
      now: NOW,
    });
    expect(metricByKey(rows, "sharesTotal")).toMatchObject({
      value: 1_256_197_800,
      source: "candles",
    });
    expect(metricByKey(rows, "sharesFloat")?.source).toBe("derived");
    expect(metricByKey(rows, "sharesFloat")?.value).toBeCloseTo(1_891_373_462_313 / 1513, -1);
    // The inferred row carries its formula so the panel can explain itself.
    expect(metricByKey(rows, "sharesFloat")?.hintKey).toBe("sym.metrics.sharesHint");
  });

  it("falls back to the stored close and derives the amplitude when the vendor is down", () => {
    const rows = buildSymbolMetrics({
      quote: null,
      stats: null,
      history: { lastClose: 1485 },
      detail: {
        stats: {
          high: 1518.51,
          low: 1472.8,
          previousClose: 1485,
          marketCap: 1_000_000_000,
          volatility30d: 0.25,
        },
      },
      now: NOW,
    });
    expect(metricByKey(rows, "amplitude")?.source).toBe("derived");
    expect(metricByKey(rows, "amplitude")?.value).toBeCloseTo((1518.51 - 1472.8) / 1485, 8);
    expect(metricByKey(rows, "marketCap")?.source).toBe("derived");
    expect(metricByKey(rows, "peDynamic")).toMatchObject({ value: null, source: "none" });
    expect(metricByKey(rows, "volatility")?.value).toBeCloseTo(0.25, 8);
  });

  it("never reports a source for a number it does not have", () => {
    const rows = buildSymbolMetrics({ now: NOW });
    for (const row of rows) {
      if (row.value === null) expect(row.source, row.key).toBe("none");
    }
    expect(rows.length).toBeGreaterThanOrEqual(20);
  });
});
