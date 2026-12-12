import { describe, expect, it } from "vitest";
import { mapHourlyBars, parseHourlyCli } from "../ingest-hourly";
import { canonicalUsTicker, hkDigits } from "../universe/non-cn";

/**
 * Offline tests for the non-CN + hourly ingest helpers (2026-12-05).
 *
 * The network-facing parts are covered by the datasource endpoint tests; these
 * pin the two *ingest* conventions that are easy to get silently wrong:
 *
 * - a Sina 60-minute bar is labelled by its **end** clock, while the platform
 *   stores hourly bars by their **start** (so `10:30+08:00` must become
 *   `09:30+08:00` = `01:30Z`, the same key the seeded synthetic bar uses);
 * - HK vendor codes are five-digit zero-padded while the seeded instruments use
 *   four-digit symbols (`0700.HK`), and a non-numeric HK symbol (index `HSI`)
 *   must be refused instead of being sent to the vendor.
 */

const SINA_60M = {
  symbol: "600519.SH",
  interval: "60m",
  bars: [
    // A-share 60m bars are labelled by their END clock: 10:30, 11:30, 14:00, 15:00.
    {
      time: "2026-12-03T11:30:00+08:00",
      open: 1477.02,
      high: 1481.0,
      low: 1475.5,
      close: 1479.2,
      volume: 1000,
    },
    {
      time: "2026-12-03T10:30:00+08:00",
      open: 1481.78,
      high: 1483.0,
      low: 1476.3,
      close: 1477.02,
      volume: 2000,
    },
    // Duplicate end clock: the later row wins on the same shifted-start key.
    {
      time: "2026-12-03T10:30:00+08:00",
      open: 1481.78,
      high: 1483.0,
      low: 1476.3,
      close: 1477.5,
      volume: 2200,
    },
    // Broken rows: zero price, high < low, bad clock, missing volume.
    { time: "2026-12-03T14:00:00+08:00", open: 0, high: 0, low: 0, close: 0, volume: 0 },
    {
      time: "2026-12-03T14:00:00+08:00",
      open: 1480,
      high: 1479,
      low: 1481,
      close: 1480,
      volume: 10,
    },
    { time: "not-a-date", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { time: "2026-12-03T15:00:00+08:00", open: 1480, high: 1482, low: 1479, close: 1481 },
  ],
};

describe("mapHourlyBars", () => {
  it("shifts the vendor end clock to the platform start key and sorts", () => {
    const bars = mapHourlyBars(SINA_60M);
    expect(bars).toEqual([
      // 10:30+08:00 end → 09:30+08:00 start = 01:30Z, the key the synthetic cn
      // hourly bars use; the duplicate collapses to the later row (close 1477.5).
      {
        time: "2026-12-03T01:30:00.000Z",
        open: 1481.78,
        high: 1483,
        low: 1476.3,
        close: 1477.5,
        volume: 2200,
      },
      // 11:30+08:00 end → 10:30+08:00 start = 02:30Z.
      {
        time: "2026-12-03T02:30:00.000Z",
        open: 1477.02,
        high: 1481,
        low: 1475.5,
        close: 1479.2,
        volume: 1000,
      },
    ]);
  });

  it("rejects a payload that is not the 60m series", () => {
    expect(() => mapHourlyBars({ interval: "5m", bars: [] })).toThrow(/60m/);
    expect(() => mapHourlyBars({})).toThrow(/60m/);
  });

  it("returns an empty list for an empty series instead of throwing", () => {
    expect(mapHourlyBars({ interval: "60m", bars: [] })).toEqual([]);
  });
});

describe("parseHourlyCli", () => {
  it("parses symbols, dedupes them case-insensitively and caps by --limit", () => {
    const options = parseHourlyCli([
      "--",
      "--symbols",
      "600519.SH, 000001.SZ,600519.SH",
      "--limit",
      "5",
      "--datalen",
      "240",
      "--sleep",
      "1200",
      "--jitter",
      "100",
      "--dry-run",
    ]);
    expect(options).toMatchObject({
      symbols: ["600519.SH", "000001.SZ"],
      limit: 5,
      datalen: 240,
      sleepMs: 1200,
      jitterMs: 100,
      dryRun: true,
    });
  });

  it("leaves symbols null when omitted (all cn instruments)", () => {
    expect(parseHourlyCli(["--"])?.symbols).toBeNull();
  });

  it("enforces the politeness floor and the vendor datalen cap", () => {
    expect(() => parseHourlyCli(["--sleep", "100"])).toThrow(/sleep/);
    expect(() => parseHourlyCli(["--datalen", "5000"])).toThrow(/datalen/);
  });

  it("prints usage and returns null for --help", () => {
    expect(parseHourlyCli(["--help"])).toBeNull();
  });
});

describe("non-CN symbol helpers", () => {
  it("canonicalises US tickers", () => {
    expect(canonicalUsTicker("aapl")).toBe("AAPL");
    expect(canonicalUsTicker(" brk.b ")).toBe("BRK.B");
    expect(() => canonicalUsTicker("600519.SH")).toThrow(/US ticker/);
  });

  it("maps four-digit seeded HK symbols to the vendor's five-digit code", () => {
    expect(hkDigits("0700.HK")).toBe("00700");
    expect(hkDigits("9988.HK")).toBe("09988");
    expect(() => hkDigits("HSI")).toThrow(/HK stock code/);
  });
});
