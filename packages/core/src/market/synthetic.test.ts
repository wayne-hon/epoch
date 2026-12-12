import { describe, expect, it } from "vitest";
import { DEMO_UNIVERSE } from "../markets";
import { aggregateCandles } from "../utils/time";
import {
  generateDailyCandles,
  generateHourlyCandles,
  SyntheticMarketDataProvider,
} from "./synthetic";

const asOf = new Date(Date.UTC(2026, 11, 1));

describe("generateDailyCandles", () => {
  const descriptor = DEMO_UNIVERSE[0]!;

  it("is deterministic for a given symbol and end date", () => {
    const first = generateDailyCandles(descriptor, asOf);
    const second = generateDailyCandles(descriptor, asOf);
    expect(first).toEqual(second);
  });

  it("produces ascending, internally consistent OHLCV bars", () => {
    const candles = generateDailyCandles(descriptor, asOf);
    expect(candles.length).toBeGreaterThan(1_000);

    for (let i = 0; i < candles.length; i += 1) {
      const candle = candles[i]!;
      expect(candle.high).toBeGreaterThanOrEqual(Math.max(candle.open, candle.close));
      expect(candle.low).toBeLessThanOrEqual(Math.min(candle.open, candle.close));
      expect(candle.low).toBeGreaterThan(0);
      expect(candle.volume).toBeGreaterThanOrEqual(0);
      if (i > 0) {
        expect(candle.time > candles[i - 1]!.time).toBe(true);
      }
    }
  });

  it("skips weekends for equities and keeps them for crypto", () => {
    const equity = generateDailyCandles(descriptor, asOf);
    const crypto = generateDailyCandles(
      DEMO_UNIVERSE.find((item) => item.symbol === "BTC-USD")!,
      asOf,
    );
    expect(equity.length).toBeLessThan(crypto.length);
    const last = new Date(equity.at(-1)!.time);
    expect([0, 6]).not.toContain(last.getUTCDay());
  });
});

describe("generateHourlyCandles", () => {
  it("emits seven bars per session that stay inside the daily range", () => {
    const descriptor = DEMO_UNIVERSE[0]!;
    const daily = generateDailyCandles(descriptor, asOf);
    const hourly = generateHourlyCandles(descriptor, daily, 10);
    expect(hourly).toHaveLength(70);
    for (const candle of hourly) {
      expect(candle.high).toBeGreaterThanOrEqual(Math.max(candle.open, candle.close));
      expect(candle.low).toBeLessThanOrEqual(Math.min(candle.open, candle.close));
    }
  });
});

describe("aggregateCandles", () => {
  it("rolls daily bars into weekly buckets", () => {
    const descriptor = DEMO_UNIVERSE[0]!;
    const daily = generateDailyCandles(descriptor, asOf);
    const weekly = aggregateCandles(daily, "1w");
    expect(weekly.length).toBeGreaterThan(100);
    expect(weekly.length).toBeLessThan(daily.length);
    expect(new Date(weekly[0]!.time).getUTCDay()).toBe(1);
    expect(weekly[0]!.open).toBe(daily[0]!.open);
  });

  it("returns an empty array for empty input", () => {
    expect(aggregateCandles([], "1M")).toEqual([]);
  });
});

describe("SyntheticMarketDataProvider", () => {
  it("pages and aggregates through a single interface", async () => {
    const provider = new SyntheticMarketDataProvider({ asOf });
    const instruments = await provider.listInstruments();
    expect(instruments.length).toBeGreaterThan(10);

    const daily = await provider.getCandles({ symbol: "AAPL", interval: "1d", limit: 30 });
    expect(daily).toHaveLength(30);

    const from = new Date(Date.UTC(2026, 0, 1));
    const filtered = await provider.getCandles({ symbol: "AAPL", interval: "1d", from });
    expect(new Date(filtered[0]!.time).getTime()).toBeGreaterThanOrEqual(from.getTime());

    const monthly = await provider.getCandles({ symbol: "AAPL", interval: "1M" });
    expect(monthly.length).toBeGreaterThan(40);

    const hourly = await provider.getCandles({ symbol: "AAPL", interval: "1h" });
    expect(hourly.length).toBeGreaterThan(100);
  });

  it("returns nothing for unknown symbols", async () => {
    const provider = new SyntheticMarketDataProvider({ asOf });
    expect(await provider.getCandles({ symbol: "NOPE", interval: "1d" })).toEqual([]);
  });
});
