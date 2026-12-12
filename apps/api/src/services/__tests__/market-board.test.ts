import { DatasourceError } from "@epoch/datasource";
import {
  addSymbolsToWatchlist,
  createDatabase,
  type DatabaseHandle,
  insertCandles,
  schema,
  upsertInstrument,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { TtlCache } from "../../lib/cache";
import {
  configureMarketBoardDatasourceClient,
  getSparkline,
  getTreemap,
  type MarketBoardDatasourceClient,
} from "../market-board";

/**
 * Service + route tests for the market-cockpit blocks:
 * `GET /api/v1/market/treemap` and `GET /api/v1/market/sparkline`.
 *
 * No network: the interface layer is a structural fake
 * (`configureMarketBoardDatasourceClient`), exactly like
 * `routes/market-pools.test.ts`. Storage is a real in-memory SQLite handle seeded
 * with instruments + daily bars, so the "stored close" fallback and the
 * sparkline series are actual repository reads, not mocks.
 */

const logger = pino({ level: "silent" });

/** Daily bars are stamped at UTC midnight; day-granular like the ingest. */
const BASE_TS = Date.UTC(2026, 11, 1);
const DAY_MS = 86_400_000;

interface SeedInstrument {
  symbol: string;
  name: string;
  sector: string | null;
  assetClass: "equity" | "index";
  exchange: "SSE" | "SZSE";
  /** Oldest → newest daily closes. */
  closes: number[];
}

/**
 * Seed universe.
 *
 * The featured watchlist of the cn market module names eight symbols; two of
 * them (`510300.SH`, `688981.SH`) are deliberately absent from the store so the
 * `skipped` path has a real fixture.
 */
const INSTRUMENTS: readonly SeedInstrument[] = [
  {
    symbol: "600519.SH",
    name: "贵州茅台",
    sector: "主要消费",
    assetClass: "equity",
    exchange: "SSE",
    closes: [80, 90, 100, 115],
  },
  {
    symbol: "000858.SZ",
    name: "五粮液",
    sector: "主要消费",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [110, 100, 100, 95],
  },
  {
    symbol: "300750.SZ",
    name: "宁德时代",
    sector: "工业",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [90, 100, 100, 120],
  },
  {
    symbol: "601318.SH",
    name: "中国平安",
    sector: "金融",
    assetClass: "equity",
    exchange: "SSE",
    closes: [100, 100, 100, 90],
  },
  {
    symbol: "002594.SZ",
    name: "比亚迪",
    sector: null,
    assetClass: "equity",
    exchange: "SZSE",
    closes: [200, 200, 200, 210],
  },
  {
    symbol: "600036.SH",
    name: "招商银行",
    sector: "金融",
    assetClass: "equity",
    exchange: "SSE",
    closes: [50, 50, 50, 50],
  },
  {
    symbol: "000555.SZ",
    name: "神州信息",
    sector: "信息技术",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [11.5, 11.6, 11.8],
  },
  // Long series for the sparkline ordering / point-count cases.
  {
    symbol: "000002.SZ",
    name: "万科A",
    sector: "房地产",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  },
  // Known instrument with no candles at all: sparkline `missing` fixture.
  {
    symbol: "600000.SH",
    name: "浦发银行",
    sector: "金融",
    assetClass: "equity",
    exchange: "SSE",
    closes: [],
  },
  {
    symbol: "000001.SH",
    name: "上证指数",
    sector: null,
    assetClass: "index",
    exchange: "SSE",
    closes: [3600, 3650, 3664, 3618],
  },
  {
    symbol: "399001.SZ",
    name: "深证成指",
    sector: null,
    assetClass: "index",
    exchange: "SZSE",
    closes: [11000, 11100, 11120, 11035],
  },
  {
    symbol: "399006.SZ",
    name: "创业板指",
    sector: null,
    assetClass: "index",
    exchange: "SZSE",
    closes: [2300, 2300, 2300, 2290],
  },
];

const BAR_DATE = (index: number): string =>
  new Date(BASE_TS + index * DAY_MS).toISOString().slice(0, 10);
const LATEST_BAR_ISO = new Date(BASE_TS + 3 * DAY_MS).toISOString();

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown;

function fakeClient(handlers: Partial<Record<string, Handler>>): MarketBoardDatasourceClient & {
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  return {
    calls,
    async run(id, params = {}) {
      calls.push({ id, params });
      const handler = handlers[id];
      if (!handler) throw new Error(`unexpected capability "${id}"`);
      const value = handler(params);
      if (value instanceof Error) throw value;
      return { data: value };
    },
  };
}

/** One normalised `quote.batch.cn` row. */
function batchQuote(
  symbol: string,
  changePercent: number,
  amount: number,
  time = "2026-12-05T15:00:00+08:00",
) {
  const prevClose = 10;
  return {
    symbol,
    price: prevClose * (1 + changePercent),
    prevClose,
    change: prevClose * changePercent,
    changePercent,
    volume: 1_000_000,
    amount,
    time,
  };
}

/** Live quotes for the six seeded featured symbols, with distinct turnover weights. */
const LIVE_WATCHLIST: Record<string, { changePercent: number; amount: number }> = {
  "600519.SH": { changePercent: 0.01, amount: 1_000 },
  "300750.SZ": { changePercent: 0.03, amount: 3_000 },
  "601318.SH": { changePercent: -0.02, amount: 2_000 },
  "000858.SZ": { changePercent: -0.04, amount: 500 },
  "002594.SZ": { changePercent: 0.05, amount: 800 },
  "600036.SH": { changePercent: 0, amount: 100 },
};

const LIVE_AS_OF = "2026-12-05T15:00:00+08:00";

function watchlistQuoteHandler(params: Record<string, unknown>): unknown {
  const symbols = (params.symbols as string[] | undefined) ?? [];
  return {
    quotes: symbols
      .filter((symbol) => LIVE_WATCHLIST[symbol] !== undefined)
      .map((symbol) => {
        const fixture = LIVE_WATCHLIST[symbol];
        if (fixture === undefined) throw new Error(`missing fixture ${symbol}`);
        return batchQuote(symbol, fixture.changePercent, fixture.amount, LIVE_AS_OF);
      }),
  };
}

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let cache: TtlCache;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  for (const seed of INSTRUMENTS) {
    const row = await upsertInstrument(handle.db, {
      symbol: seed.symbol,
      name: seed.name,
      market: "cn",
      exchange: seed.exchange,
      currency: "CNY",
      assetClass: seed.assetClass,
      sector: seed.sector,
      country: "CN",
      sharesOutstanding: null,
      lotSize: 100,
      priceLimitPct: seed.assetClass === "index" ? null : 0.1,
    });
    await insertCandles(
      handle.db,
      seed.closes.map((close, index) => ({
        instrumentId: row.id,
        interval: "1d" as const,
        ts: new Date(BASE_TS + index * DAY_MS),
        open: close,
        high: close,
        low: close,
        close,
        volume: 1_000_000,
      })),
    );
  }
  cache = new TtlCache();
  app = createApp({
    db: handle.db,
    cache,
    auth: null,
    config: {
      version: "test",
      apiUrl: "http://localhost:4000",
      webOrigin: "http://localhost:3000",
      trustedOrigins: ["http://localhost:3000"],
    },
    logger,
  });
}, 120_000);

afterAll(async () => {
  configureMarketBoardDatasourceClient(null);
  await handle.close();
});

beforeEach(async () => {
  configureMarketBoardDatasourceClient(null);
  cache.invalidate();
  // The featured watchlist is per-test state; the market definition's
  // `featuredSymbols` is the fallback when no list is seeded.
  await handle.db.delete(schema.watchlistItems);
  await handle.db.delete(schema.watchlists);
});

/** Seed the featured cn watchlist with a specific symbol order. */
async function setFeaturedWatchlist(symbols: readonly string[]): Promise<void> {
  const [featured] = await handle.db
    .insert(schema.watchlists)
    .values({ name: "Featured CN", market: "cn", isFeatured: true })
    .returning();
  if (featured === undefined) throw new Error("failed to create featured watchlist");
  await addSymbolsToWatchlist(handle.db, featured.id, [...symbols]);
}

/* ------------------------------------------------------------------ */
/* Treemap                                                             */
/* ------------------------------------------------------------------ */

describe("GET /api/v1/market/treemap", () => {
  it("groups the watchlist live quotes by sector with turnover weights", async () => {
    const client = fakeClient({ "quote.batch.cn": watchlistQuoteHandler });
    const block = await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 }, client);

    expect(block.status).toBe("ok");
    expect(block.data?.source).toBe("live");
    expect(block.data?.universe).toBe("watchlist");
    // asOf is the vendor print clock, not the request clock.
    expect(block.data?.asOf).toBe(new Date(LIVE_AS_OF).toISOString());
    // One batch covers the six seeded featured symbols (≤20).
    expect(client.calls).toEqual([
      {
        id: "quote.batch.cn",
        params: {
          symbols: ["600519.SH", "300750.SZ", "601318.SH", "000858.SZ", "002594.SZ", "600036.SH"],
        },
      },
    ]);

    const groups = block.data?.groups ?? [];
    expect(groups.map((group) => group.sector)).toEqual(["工业", "金融", "主要消费", "其他"]);
    expect(groups[0]?.weight).toBe(3_000);
    expect(groups[0]?.nodes[0]?.symbol).toBe("300750.SZ");
    // 主要消费: 600519 (1000) + 000858 (500), nodes ordered by weight.
    const consumer = groups.find((group) => group.sector === "主要消费");
    expect(consumer?.nodes.map((node) => node.symbol)).toEqual(["600519.SH", "000858.SZ"]);
    const maotai = consumer?.nodes[0];
    expect(maotai?.price).toBeCloseTo(10.1, 10);
    expect(maotai?.changePercent).toBe(0.01);
    expect(maotai?.amount).toBe(1_000);
    expect(maotai?.weight).toBe(1_000);
    expect(maotai?.cached).toBeUndefined();
  });

  it("puts instruments without a sector in the 其他 group", async () => {
    configureMarketBoardDatasourceClient(fakeClient({ "quote.batch.cn": watchlistQuoteHandler }));
    const block = await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 });
    const other = block.data?.groups.find((group) => group.sector === "其他");
    expect(other?.nodes.map((node) => node.symbol)).toEqual(["002594.SZ"]);
    expect(other?.nodes[0]?.sector).toBe("其他");
  });

  it("uses the signed-in user's own watchlist instead of the featured list", async () => {
    await handle.db
      .insert(schema.users)
      .values({
        id: "user-r43",
        name: "Desk User",
        email: "desk-r43@example.com",
        role: "researcher",
      })
      .onConflictDoNothing();
    const [list] = await handle.db
      .insert(schema.watchlists)
      .values({ userId: "user-r43", name: "My list", market: "cn", isFeatured: false })
      .returning();
    if (list === undefined) throw new Error("failed to create user watchlist");
    await addSymbolsToWatchlist(handle.db, list.id, ["300750.SZ", "600519.SH"]);

    const client = fakeClient({ "quote.batch.cn": watchlistQuoteHandler });
    const block = await getTreemap(
      handle.db,
      cache,
      { universe: "watchlist", limit: 60, userId: "user-r43" },
      client,
    );

    expect(client.calls).toEqual([
      { id: "quote.batch.cn", params: { symbols: ["300750.SZ", "600519.SH"] } },
    ]);
    const tiles = block.data?.groups.flatMap((group) => group.nodes) ?? [];
    expect(tiles.map((node) => node.symbol).sort()).toEqual(["300750.SZ", "600519.SH"]);
  });

  it("falls back to stored daily closes and dates them from storage", async () => {
    const client = fakeClient({
      "quote.batch.cn": () => new DatasourceError("upstream_blocked", "no licence"),
    });
    const block = await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 }, client);

    expect(block.status).toBe("ok");
    expect(block.data?.source).toBe("cached");
    // The actual data date: the newest stored bar, never the request clock.
    expect(block.data?.asOf).toBe(LATEST_BAR_ISO);
    expect(block.note).toContain("stored daily closes");
    expect(block.note).toContain(BAR_DATE(3));

    const maotai = block.data?.groups
      .flatMap((group) => group.nodes)
      .find((node) => node.symbol === "600519.SH");
    expect(maotai?.price).toBe(115);
    expect(maotai?.changePercent).toBeCloseTo(0.15, 10);
    expect(maotai?.cached).toBe(true);
    expect(maotai?.amount).toBeUndefined();
    // The two featured symbols we do not track have no tile and are counted.
    expect(block.data?.skipped).toBe(2);
  });

  it("keeps live tiles live and flags only the fallen-back ones when the batch is partial", async () => {
    const client = fakeClient({
      "quote.batch.cn": (params) => {
        const symbols = (params.symbols as string[] | undefined) ?? [];
        return {
          quotes: symbols
            .filter((symbol) => symbol === "600519.SH")
            .map((symbol) => batchQuote(symbol, 0.01, 1_000, LIVE_AS_OF)),
        };
      },
    });
    const block = await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 }, client);

    expect(block.data?.source).toBe("live");
    expect(block.data?.asOf).toBe(new Date(LIVE_AS_OF).toISOString());
    // 1 live + 5 stored tiles; the note is the honest partial-degradation record.
    expect(block.data?.note).toContain("5 of 6 tile(s) fell back to stored daily closes");
    expect(block.data?.note).toContain(BAR_DATE(3));
    const tiles = block.data?.groups.flatMap((group) => group.nodes) ?? [];
    expect(tiles.filter((node) => node.cached === true)).toHaveLength(5);
    expect(tiles.find((node) => node.symbol === "600519.SH")?.cached).toBeUndefined();
  });

  it("routes index symbols through index.quote.cn and stocks through the batch feed", async () => {
    await setFeaturedWatchlist(["600519.SH", "000001.SH"]);
    const client = fakeClient({
      "quote.batch.cn": () => ({
        quotes: [batchQuote("600519.SH", 0.01, 500, "2026-12-05T15:00:00+08:00")],
      }),
      "index.quote.cn": () => ({
        symbol: "000001.SH",
        price: 3_618.69,
        prevClose: 3_664.02,
        change: -45.33,
        changePercent: -0.01237,
        amount: 934_160_268_200,
        time: "2026-12-05T15:00:05+08:00",
      }),
    });
    const block = await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 }, client);

    expect(block.data?.source).toBe("live");
    expect(block.data?.asOf).toBe(new Date("2026-12-05T15:00:05+08:00").toISOString());
    expect(client.calls).toEqual([
      { id: "quote.batch.cn", params: { symbols: ["600519.SH"] } },
      { id: "index.quote.cn", params: { symbol: "000001.SH" } },
    ]);
    const tiles = block.data?.groups.flatMap((group) => group.nodes) ?? [];
    const index = tiles.find((node) => node.symbol === "000001.SH");
    expect(index?.isIndex).toBe(true);
    expect(index?.price).toBeCloseTo(3_618.69, 10);
    expect(index?.amount).toBe(934_160_268_200);
    // Indices are not equities: their missing sector still groups under 其他.
    expect(index?.sector).toBe("其他");
    expect(tiles.find((node) => node.symbol === "600519.SH")?.isIndex).toBeUndefined();
  });

  it("builds the pools universe from the three hot pools, capped at 40 symbols", async () => {
    const poolRows = (prefix: string, count: number) =>
      Array.from({ length: count }, (_value, index) => ({
        symbol: `${prefix}${String(index).padStart(3, "0")}.SZ`,
        name: `${prefix}-${index}`,
        price: 10 + index / 100,
        changePercent: 0.1,
      }));
    const pools: Record<string, unknown> = {
      limit_up: { rows: poolRows("0001", 25) },
      strong: { rows: poolRows("0002", 20) },
      broken: { rows: poolRows("0003", 10) },
    };
    const client = fakeClient({
      "equity.pool.cn": (params) => pools[String(params.pool)],
      "quote.batch.cn": (params) => {
        const symbols = (params.symbols as string[] | undefined) ?? [];
        return { quotes: symbols.map((symbol) => batchQuote(symbol, 0.02, 100)) };
      },
    });
    const block = await getTreemap(handle.db, cache, { universe: "pools", limit: 60 }, client);

    expect(block.status).toBe("ok");
    expect(block.data?.source).toBe("live");
    expect(block.note).toContain("capped at 40");
    const poolCalls = client.calls.filter((call) => call.id === "equity.pool.cn");
    expect(poolCalls.map((call) => call.params.pool)).toEqual(["limit_up", "strong", "broken"]);
    const batchCalls = client.calls.filter((call) => call.id === "quote.batch.cn");
    expect(batchCalls).toHaveLength(2);
    const batchSizes = batchCalls.map(
      (call) => ((call.params.symbols as string[] | undefined) ?? []).length,
    );
    expect(batchSizes).toEqual([20, 20]);
    // 55 pool rows de-duplicated and capped at 40: 2 batches, 40 tiles.
    const tiles = block.data?.groups.flatMap((group) => group.nodes) ?? [];
    expect(tiles).toHaveLength(40);
    expect(block.data?.skipped).toBeUndefined();
  });

  it("degrades to unavailable when no pool can be read", async () => {
    const client = fakeClient({
      "equity.pool.cn": () => new DatasourceError("network_error", "upstream down"),
    });
    const block = await getTreemap(handle.db, cache, { universe: "pools", limit: 60 }, client);
    expect(block.status).toBe("unavailable");
    expect(block.data).toBeUndefined();
    expect(block.note).toContain("limit_up");
    expect(block.note).toContain("network_error");
  });

  it("truncates to limit by weight", async () => {
    const client = fakeClient({
      "quote.batch.cn": () => new DatasourceError("upstream_blocked", "no licence"),
    });
    const block = await getTreemap(handle.db, cache, { universe: "watchlist", limit: 2 }, client);
    const tiles = block.data?.groups.flatMap((group) => group.nodes) ?? [];
    expect(tiles.map((node) => node.symbol)).toEqual(["300750.SZ", "600519.SH"]);
  });

  it("caches the live treemap for 2 seconds", async () => {
    const client = fakeClient({ "quote.batch.cn": watchlistQuoteHandler });
    await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 }, client);
    await getTreemap(handle.db, cache, { universe: "watchlist", limit: 60 }, client);
    expect(client.calls).toHaveLength(1);
  });

  it("serves 200 with the treemap contract and a 2s Cache-Control", async () => {
    configureMarketBoardDatasourceClient(fakeClient({ "quote.batch.cn": watchlistQuoteHandler }));
    const response = await app.request("/api/v1/market/treemap?universe=watchlist&limit=10");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=2");
    const body = (await response.json()) as {
      status: string;
      data?: { asOf: string; universe: string; source: string; groups: unknown[] };
      note?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.data?.universe).toBe("watchlist");
    expect(body.data?.source).toBe("live");
    expect(body.data?.groups).toHaveLength(4);
    expect(new Date(body.data?.asOf ?? "").toString()).not.toBe("Invalid Date");
  });

  it("rejects an illegal universe or an out-of-range limit with the shared 400 envelope", async () => {
    for (const query of [
      "universe=sectors",
      "universe=watchlist&limit=0",
      "universe=watchlist&limit=999",
    ]) {
      const response = await app.request(`/api/v1/market/treemap?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code, query).toBe("VALIDATION_ERROR");
    }
  });
});

/* ------------------------------------------------------------------ */
/* Sparkline                                                           */
/* ------------------------------------------------------------------ */

describe("GET /api/v1/market/sparkline", () => {
  it("returns the newest closes per symbol in request order with from/to", async () => {
    configureMarketBoardDatasourceClient(fakeClient({}));
    const cacheForCall = new TtlCache();
    const block = await getSparkline(handle.db, cacheForCall, {
      symbols: ["000002.SZ", "600519.SH"],
      points: 40,
    });

    expect(block.status).toBe("ok");
    expect(block.data?.series.map((entry) => entry.symbol)).toEqual(["000002.SZ", "600519.SH"]);
    const vanke = block.data?.series[0];
    expect(vanke?.closes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(vanke?.from).toBe(new Date(BASE_TS).toISOString());
    expect(vanke?.to).toBe(new Date(BASE_TS + 9 * DAY_MS).toISOString());
    // 600519 has four stored bars, oldest → newest.
    expect(block.data?.series[1]?.closes).toEqual([80, 90, 100, 115]);
    expect(block.data?.missing).toBeUndefined();
  });

  it("keeps only the most recent N points", async () => {
    configureMarketBoardDatasourceClient(fakeClient({}));
    const response = await app.request("/api/v1/market/sparkline?symbols=000002.SZ&points=3");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { series: Array<{ closes: number[]; from: string; to: string }> };
    };
    expect(body.status).toBe("ok");
    expect(body.data?.series[0]?.closes).toEqual([8, 9, 10]);
    expect(body.data?.series[0]?.from).toBe(new Date(BASE_TS + 7 * DAY_MS).toISOString());
    expect(body.data?.series[0]?.to).toBe(new Date(BASE_TS + 9 * DAY_MS).toISOString());
  });

  it("lists missing symbols and keeps the answered ones", async () => {
    configureMarketBoardDatasourceClient(fakeClient({}));
    const block = await getSparkline(handle.db, new TtlCache(), {
      symbols: ["600519.SH", "999999.SZ", "600000.SH"],
      points: 40,
    });
    expect(block.status).toBe("ok");
    expect(block.data?.series.map((entry) => entry.symbol)).toEqual(["600519.SH"]);
    // Unknown symbol + known instrument with no candles are both "missing".
    expect(block.data?.missing).toEqual(["999999.SZ", "600000.SH"]);
    expect(block.note).toContain("no stored daily close");
  });

  it("is unavailable when no requested symbol has a stored close", async () => {
    configureMarketBoardDatasourceClient(fakeClient({}));
    const block = await getSparkline(handle.db, new TtlCache(), {
      symbols: ["999999.SZ"],
      points: 40,
    });
    expect(block.status).toBe("unavailable");
    expect(block.data).toBeUndefined();
    expect(block.note).toContain("No stored daily close");
  });

  it("reads only storage: no datasource call, 60s Cache-Control", async () => {
    const client = fakeClient({});
    configureMarketBoardDatasourceClient(client);
    const response = await app.request("/api/v1/market/sparkline?symbols=600519.SH,000002.SZ");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(client.calls).toEqual([]);
    const body = (await response.json()) as { status: string; data?: { series: unknown[] } };
    expect(body.status).toBe("ok");
    expect(body.data?.series).toHaveLength(2);
  });

  it("caches the sparkline for 60 seconds", async () => {
    const cacheForCall = new TtlCache();
    const first = await getSparkline(handle.db, cacheForCall, {
      symbols: ["600519.SH"],
      points: 40,
    });
    const second = await getSparkline(handle.db, cacheForCall, {
      symbols: ["600519.SH"],
      points: 40,
    });
    expect(second).toBe(first);
  });

  it("rejects illegal symbol lists and out-of-range points with the shared 400 envelope", async () => {
    const tooMany = Array.from(
      { length: 51 },
      (_value, index) => `600${String(index).padStart(3, "0")}.SH`,
    ).join(",");
    for (const query of [
      "symbols=",
      "symbols=600519.SH,",
      "symbols=600519.SH,,000002.SZ",
      "symbols=not a symbol",
      `symbols=${tooMany}`,
      "symbols=600519.SH&points=0",
      "symbols=600519.SH&points=61",
      "symbols=600519.SH&points=abc",
    ]) {
      const response = await app.request(`/api/v1/market/sparkline?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code, query).toBe("VALIDATION_ERROR");
    }
  });

  it("documents both operations in the OpenAPI contract", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/api/v1/market/treemap"]?.get?.operationId).toBe("getMarketTreemap");
    expect(document.paths["/api/v1/market/sparkline"]?.get?.operationId).toBe("getMarketSparkline");
  });
});
