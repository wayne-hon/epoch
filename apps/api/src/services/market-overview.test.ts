import { createSyntheticProvider, DEMO_UNIVERSE } from "@epoch/core";
import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle, insertCandles, upsertInstrument } from "@epoch/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TtlCache } from "../lib/cache";
import {
  configureOverviewDatasourceClient,
  getOverview,
  getSummaries,
  type OverviewDatasourceClient,
  overlayLiveIndexQuotes,
} from "./market";

/**
 * Service-level tests for the live index overlay in `getOverview`.
 *
 * No network: the interface layer is a structural fake (`OverviewDatasourceClient`),
 * exactly like the route tests' `configureQuotesDatasourceClient`. Storage is an
 * in-memory SQLite handle seeded from the synthetic provider, so the "stored"
 * side of the merge is real repository output (quote + sparkline), not a mock.
 */

const asOf = new Date(Date.UTC(2026, 11, 1));
const INDEX_SYMBOLS = ["000001.SH", "399001.SZ", "399006.SZ"] as const;

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown;

function fakeClient(handler: Handler): OverviewDatasourceClient & { calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  return {
    calls,
    async run(id, params = {}) {
      calls.push({ id, params });
      const value = handler(params);
      if (value instanceof Error) throw value;
      return { data: value };
    },
  };
}

/** Live fixture shaped like the `/hsindex/real/time` normalised payload. */
const LIVE_000001 = {
  symbol: "000001.SH",
  price: 3618.689,
  prevClose: 3664.021,
  change: -45.332,
  changePercent: -0.012372,
  open: 3685.622,
  high: 3685.622,
  low: 3607.62,
  volume: 53_889_076_000,
  amount: 934_160_268_200,
  time: "2026-12-04T15:00:06+08:00",
};

const LIVE_399001 = {
  ...LIVE_000001,
  symbol: "399001.SZ",
  price: 11_035.2,
  prevClose: 11_120.5,
  change: -85.3,
  changePercent: -0.00767,
  high: 11_140.1,
  low: 11_010.7,
  time: "2026-12-04T15:00:07+08:00",
};

const LIVE_399006 = {
  ...LIVE_000001,
  symbol: "399006.SZ",
  price: 2_290.5,
  prevClose: 2_300.1,
  change: -9.6,
  changePercent: -0.00417,
  time: "2026-12-04T15:00:05+08:00",
};

function liveQuoteFor(symbol: string): unknown {
  if (symbol === "000001.SH") return LIVE_000001;
  if (symbol === "399001.SZ") return LIVE_399001;
  if (symbol === "399006.SZ") return LIVE_399006;
  throw new DatasourceError("invalid_params", `unexpected symbol ${symbol}`);
}

let handle: DatabaseHandle;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const provider = createSyntheticProvider({ asOf });
  for (const symbol of INDEX_SYMBOLS) {
    const descriptor = DEMO_UNIVERSE.find((item) => item.symbol === symbol);
    if (!descriptor) throw new Error(`missing descriptor ${symbol}`);
    const row = await upsertInstrument(handle.db, {
      symbol: descriptor.symbol,
      name: descriptor.name,
      market: descriptor.market,
      exchange: descriptor.exchange,
      board: descriptor.board,
      currency: descriptor.currency,
      assetClass: descriptor.assetClass,
      sector: descriptor.sector,
      country: descriptor.country,
      sharesOutstanding: descriptor.sharesOutstanding,
      lotSize: descriptor.lotSize,
      priceLimitPct: descriptor.priceLimitPct,
      description: descriptor.description,
    });
    const candles = await provider.getCandles({ symbol, interval: "1d" });
    await insertCandles(
      handle.db,
      candles.map((candle) => ({
        instrumentId: row.id,
        interval: "1d" as const,
        ts: new Date(candle.time),
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
      })),
    );
  }
}, 120_000);

afterAll(async () => {
  configureOverviewDatasourceClient(null);
  await handle.close();
});

beforeEach(() => {
  configureOverviewDatasourceClient(null);
  delete process.env.BY_API_KEY;
});

/** The stored index summaries the overlay starts from (fresh cache per call). */
async function storedIndices() {
  const summaries = await getSummaries(handle.db, new TtlCache(), "cn");
  return summaries.filter((summary) => summary.assetClass === "index");
}

describe("getOverview live index overlay", () => {
  it("overrides only the quote block and keeps the DB sparkline", async () => {
    const stored = await storedIndices();
    const storedIndex = stored.find((summary) => summary.symbol === "000001.SH");
    expect(storedIndex).toBeDefined();

    const client = fakeClient((params) => liveQuoteFor(String(params.symbol)));
    const overlay = await overlayLiveIndexQuotes(client, INDEX_SYMBOLS, stored);

    const index = overlay.indices.find((summary) => summary.symbol === "000001.SH");
    expect(index).toBeDefined();
    expect(index?.quote.price).toBe(3618.689);
    expect(index?.quote.previousClose).toBe(3664.021);
    expect(index?.quote.change).toBe(-45.332);
    expect(index?.quote.changePercent).toBeCloseTo(-0.012372, 12);
    expect(index?.quote.dayHigh).toBe(3685.622);
    expect(index?.quote.dayLow).toBe(3607.62);
    expect(index?.quote.volume).toBe(53_889_076_000);
    // `updatedAt` is the vendor print clock, never the request time.
    expect(index?.quote.updatedAt).toBe("2026-12-04T15:00:06+08:00");
    // Identity + DB-derived sparkline survive the merge.
    expect(index?.name).toBe(storedIndex?.name);
    expect(index?.sparkline).toEqual(storedIndex?.sparkline);

    // One capability call per index symbol, in registry order.
    expect(client.calls).toEqual(
      INDEX_SYMBOLS.map((symbol) => ({ id: "index.quote.cn", params: { symbol } })),
    );

    expect(overlay.status).toBe("live");
    // Freshest print across the three rows (399001 printed last).
    expect(overlay.asOf).toBe("2026-12-04T15:00:07+08:00");
    expect(overlay.staleSymbols).toBeUndefined();
  });

  it("serves the stored snapshot first and refreshes live in the background", async () => {
    const client = fakeClient((params) => liveQuoteFor(String(params.symbol)));
    const cache = new TtlCache();

    // First paint must not block on the vendor chain (0.5–1.2s per index).
    const first = await getOverview(handle.db, cache, "cn", client);
    expect(first.live.indices).toBe("cached");

    // The background refresh fills the cache; the next read is live.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await getOverview(handle.db, cache, "cn", client);
    expect(second.live.indices).toBe("live");
    expect(second.indices.find((summary) => summary.symbol === "000001.SH")?.quote.price).toBe(
      3618.689,
    );
    expect(second.asOf).toBe(second.live.asOf);
  });

  it("reports a partial refresh as live with staleSymbols for the stored rows", async () => {
    const stored = await storedIndices();
    const stored399001 = stored.find((summary) => summary.symbol === "399001.SZ");

    const client = fakeClient((params) => {
      if (params.symbol === "399001.SZ") {
        return new DatasourceError("network_error", "upstream down");
      }
      return liveQuoteFor(String(params.symbol));
    });
    const overlay = await overlayLiveIndexQuotes(client, INDEX_SYMBOLS, stored);

    expect(overlay.status).toBe("live");
    expect(overlay.staleSymbols).toEqual(["399001.SZ"]);
    // The failed row stays on its stored summary; the others are refreshed.
    const fallback = overlay.indices.find((summary) => summary.symbol === "399001.SZ");
    expect(fallback?.quote).toEqual(stored399001?.quote);
    expect(overlay.indices.find((summary) => summary.symbol === "000001.SH")?.quote.price).toBe(
      3618.689,
    );
    expect(overlay.asOf).toBe("2026-12-04T15:00:06+08:00");
  });

  it("falls back to the stored summaries when the realtime feed fails entirely", async () => {
    const stored = await storedIndices();
    const client = fakeClient(
      () => new DatasourceError("blocked_endpoint", "no runnable index source"),
    );
    const overview = await getOverview(handle.db, new TtlCache(), "cn", client);

    expect(overview.live.indices).toBe("cached");
    expect(overview.indices.map((summary) => summary.symbol)).toEqual([...INDEX_SYMBOLS]);
    for (const summary of stored) {
      const rendered = overview.indices.find((item) => item.symbol === summary.symbol);
      expect(rendered?.quote).toEqual(summary.quote);
      expect(rendered?.sparkline).toEqual(summary.sparkline);
    }
    // `asOf` is the stored quote time, never the request clock.
    const latestStored = [...stored]
      .map((summary) => summary.quote.updatedAt)
      .sort()
      .at(-1);
    expect(overview.asOf).toBe(latestStored);
    expect(overview.live.asOf).toBe(overview.asOf);
    expect(overview.live.staleSymbols).toBeUndefined();
  });

  it("makes no live attempt without a licensed source (no BY_API_KEY)", async () => {
    const stored = await storedIndices();
    const overview = await getOverview(handle.db, new TtlCache(), "cn");

    expect(overview.live.indices).toBe("cached");
    for (const summary of stored) {
      const rendered = overview.indices.find((item) => item.symbol === summary.symbol);
      expect(rendered?.quote).toEqual(summary.quote);
    }
  });

  it("reports missing when no stored index row exists, even with live quotes", async () => {
    const client = fakeClient(() => LIVE_000001);
    const overlay = await overlayLiveIndexQuotes(client, ["000001.SH"], []);

    expect(overlay.indices).toEqual([]);
    expect(overlay.status).toBe("missing");
    // No print survived: the method must still return a valid ISO instant.
    expect(new Date(overlay.asOf).toString()).not.toBe("Invalid Date");
    expect(client.calls).toHaveLength(1);
  });
});
