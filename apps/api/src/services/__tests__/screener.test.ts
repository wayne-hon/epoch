import {
  addSymbolsToWatchlist,
  createDatabase,
  createWatchlist,
  type DatabaseHandle,
  insertCandles,
  schema,
  upsertInstrument,
  upsertInstrumentIndustries,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import {
  SCREENER_FIELDS,
  type ScreenerQuery,
  ScreenerQuerySchema,
  type ScreenerResponse,
} from "../../contracts";
import { TtlCache } from "../../lib/cache";
import { findTool } from "../../mcp/catalog";
import {
  configureScreenerDatasourceClient,
  matchesScreenerFilter,
  queryScreener,
  readLiveQuotes,
  type ScreenerDatasourceClient,
} from "../screener";

/**
 * Service + route + MCP tests for the stock screener
 * (`POST /api/v1/screener/query`, MCP `screen_stocks`).
 *
 * Storage is a real migrated in-memory SQLite handle seeded with six cn
 * instruments (five with daily closes, one with a single bar, one with none, one
 * index and one US listing that must never appear). The live path is a fake
 * interface-layer client whose payload mirrors the normalised `quote.all.cn`
 * shape — no network, and the fake deliberately omits vendor cells on some rows
 * so the "a missing field does not participate" rule is pinned by tests.
 */

const logger = pino({ level: "silent" });
/** 2026-12-03 UTC; the second bar is 2026-12-04, the newest stored data date. */
const BASE_TS = Date.UTC(2026, 11, 3);
const DAY_MS = 86_400_000;
const LATEST_BAR_DATE = "2026-12-04";
const SNAPSHOT_CLOCK = "2026-12-04T15:35:03+08:00";

interface SeedInstrument {
  symbol: string;
  name: string;
  market: "cn" | "us";
  assetClass: "equity" | "index";
  exchange: "SSE" | "SZSE" | "NASDAQ";
  board?: string;
  closes: number[];
  volumes: number[];
}

const INSTRUMENTS: readonly SeedInstrument[] = [
  {
    symbol: "600519.SH",
    name: "贵州茅台",
    market: "cn",
    assetClass: "equity",
    exchange: "SSE",
    board: "主板",
    closes: [100, 110],
    volumes: [80, 100],
  },
  {
    symbol: "000001.SZ",
    name: "平安银行",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    board: "主板",
    closes: [10, 9],
    volumes: [150, 200],
  },
  {
    symbol: "002594.SZ",
    name: "比亚迪",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    board: "主板",
    closes: [200, 208],
    volumes: [90, 100],
  },
  {
    symbol: "300750.SZ",
    name: "宁德时代",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    board: "创业板",
    // One bar only: price exists, changePercent does not.
    closes: [90],
    volumes: [50],
  },
  {
    symbol: "600000.SH",
    name: "浦发银行",
    market: "cn",
    assetClass: "equity",
    exchange: "SSE",
    board: "主板",
    // No bars at all: the instrument is in the universe with no metrics.
    closes: [],
    volumes: [],
  },
  {
    symbol: "000001.SH",
    name: "上证指数",
    market: "cn",
    assetClass: "index",
    exchange: "SSE",
    closes: [3600, 3552],
    volumes: [280, 300],
  },
  {
    symbol: "AAPL",
    name: "Apple",
    market: "us",
    assetClass: "equity",
    exchange: "NASDAQ",
    closes: [1, 2],
    volumes: [1, 1],
  },
];

const INDUSTRIES = [
  { symbol: "600519.SH", industry: "白酒", industryCode: "sw_bj" },
  { symbol: "000001.SZ", industry: "银行", industryCode: "sw_yh" },
  { symbol: "600000.SH", industry: "银行", industryCode: "sw_yh" },
] as const;

/**
 * Whole-market snapshot fixture (normalised `quote.all.cn` rows).
 *
 * Six rows: 688709.SH is deliberately **not** tracked locally (no name/industry/
 * board — the engine must not invent one), three rows omit the vendor metrics
 * (`002594.SZ`, `600000.SH`, `300750.SZ`) so a condition on those fields must
 * exclude them rather than treat them as 0.
 */
const LIVE_QUOTES = [
  {
    symbol: "600519.SH",
    price: 1513,
    changePercent: 0.018855,
    amount: 8_658_151_400,
    volume: 5_751_546,
    marketCap: 1_893_373_462_313,
    floatMarketCap: 1_893_373_462_313,
    turnoverRate: 0.0046,
    amplitude: 0.0308,
    pe: 21.6,
    pb: 6.84,
    volumeRatio: 1.02,
    pct60: -0.125,
    pctYtd: 0.0833,
    time: SNAPSHOT_CLOCK,
  },
  {
    symbol: "000001.SZ",
    price: 12.19,
    changePercent: 0.007442,
    amount: 1_849_947_000,
    volume: 153_325_541,
    marketCap: 236_000_000_000,
    floatMarketCap: 236_000_000_000,
    turnoverRate: 0.0078,
    amplitude: 0.0231,
    pe: 4.49,
    pb: 0.49,
    volumeRatio: 0.88,
    pct60: 0.055,
    pctYtd: -0.032,
    time: SNAPSHOT_CLOCK,
  },
  {
    symbol: "002594.SZ",
    price: 208,
    changePercent: 0.04,
    amount: 5_000_000_000,
    volume: 20_000_000,
    marketCap: 800_000_000_000,
    floatMarketCap: 600_000_000_000,
    time: SNAPSHOT_CLOCK,
  },
  {
    symbol: "300750.SZ",
    price: 300,
    changePercent: -0.02,
    amount: 2_000_000_000,
    volume: 6_000_000,
    marketCap: 1_200_000_000_000,
    floatMarketCap: 1_000_000_000_000,
    time: SNAPSHOT_CLOCK,
  },
  {
    symbol: "688709.SH",
    price: 25.24,
    changePercent: 0.2002,
    amount: 100_000_000,
    volume: 4_000_000,
    marketCap: 20_000_000_000,
    floatMarketCap: 10_000_000_000,
    pe: 55,
    pb: 3.2,
    time: SNAPSHOT_CLOCK,
  },
  {
    symbol: "600000.SH",
    price: 8.5,
    changePercent: -0.01,
    amount: 200_000_000,
    volume: 20_000_000,
    marketCap: 250_000_000_000,
    floatMarketCap: 250_000_000_000,
    time: SNAPSHOT_CLOCK,
  },
];

/** Fake interface-layer client returning a fixed payload. */
function snapshotClient(quotes: unknown): ScreenerDatasourceClient {
  return { run: async () => ({ data: { quotes } }) };
}

const LIVE_CLIENT = snapshotClient(LIVE_QUOTES);

/** Fake client whose upstream always fails (drives the stored fallback). */
const FAILING_CLIENT: ScreenerDatasourceClient = {
  run: async () => {
    throw new Error("vendor down");
  },
};

/** Parse one request through the real contract so defaults are applied. */
function request(input: unknown): ScreenerQuery {
  return ScreenerQuerySchema.parse(input);
}

/** Small helpers over the degradable block. */
function dataOf(response: ScreenerResponse) {
  if (response.status !== "ok" || response.data === undefined) {
    throw new Error(`expected ok block, got ${response.status}: ${response.note ?? ""}`);
  }
  return response.data;
}

function symbolsOf(response: ScreenerResponse): string[] {
  return dataOf(response).rows.map((row) => row.symbol);
}

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let cache: TtlCache;

async function seedDatabase(target: DatabaseHandle): Promise<void> {
  for (const seed of INSTRUMENTS) {
    const row = await upsertInstrument(target.db, {
      symbol: seed.symbol,
      name: seed.name,
      market: seed.market,
      exchange: seed.exchange,
      currency: seed.market === "us" ? "USD" : "CNY",
      assetClass: seed.assetClass,
      board: seed.board,
      sector: null,
      country: seed.market === "us" ? "US" : "CN",
      sharesOutstanding: null,
      lotSize: 100,
      priceLimitPct: seed.assetClass === "index" ? null : 0.1,
    });
    await insertCandles(
      target.db,
      seed.closes.map((close, index) => ({
        instrumentId: row.id,
        interval: "1d" as const,
        ts: new Date(BASE_TS + index * DAY_MS),
        open: close,
        high: close,
        low: close,
        close,
        volume: seed.volumes[index] ?? 0,
      })),
    );
  }
  await upsertInstrumentIndustries(
    target.db,
    INDUSTRIES.map((entry) => ({
      symbol: entry.symbol,
      industry: entry.industry,
      industryCode: entry.industryCode,
      source: "biying:hszg",
    })),
  );

  // Anonymous callers screen the featured watchlist.
  const [featured] = await target.db
    .insert(schema.watchlists)
    .values({ name: "Featured", market: "cn", isFeatured: true })
    .returning();
  if (featured === undefined) throw new Error("failed to seed featured watchlist");
  await addSymbolsToWatchlist(target.db, featured.id, ["600519.SH", "000001.SZ"]);

  // A signed-in user owns a different list: the engine must prefer it.
  await target.db
    .insert(schema.users)
    .values({ id: "user-screener", name: "Screener Tester", email: "screener@example.com" });
  await createWatchlist(target.db, {
    userId: "user-screener",
    name: "Mine",
    market: "cn",
    symbols: ["002594.SZ"],
  });
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await seedDatabase(handle);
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
  // The POST route and the MCP tool resolve the process-wide client: point it at
  // the fixture so neither test touches the network.
  configureScreenerDatasourceClient(LIVE_CLIENT);
}, 60_000);

afterAll(async () => {
  configureScreenerDatasourceClient(null);
  await handle.close();
});

beforeEach(() => {
  cache.invalidate();
});

describe("live screening", () => {
  it("screens the whole live universe and reports full field availability", async () => {
    const response = await queryScreener(handle.db, request({}), { client: LIVE_CLIENT });
    const data = dataOf(response);
    expect(data.source).toBe("live");
    expect(data.total).toBe(6);
    expect(data.matched).toBe(6);
    expect(data.rows).toHaveLength(6);
    expect(data.asOf).toBe(SNAPSHOT_CLOCK);
    // The full whitelist carries at least one value across this payload.
    expect(new Set(data.fieldsAvailable)).toEqual(new Set(SCREENER_FIELDS));
    expect(response.note).toContain("not in the local instrument store");
  });

  it("never invents identity for an untracked snapshot row", async () => {
    const data = dataOf(await queryScreener(handle.db, request({}), { client: LIVE_CLIENT }));
    const untracked = data.rows.find((row) => row.symbol === "688709.SH");
    expect(untracked).toBeDefined();
    expect(untracked?.price).toBe(25.24);
    expect(untracked?.pe).toBe(55);
    expect(untracked?.name).toBeUndefined();
    expect(untracked?.industry).toBeUndefined();
    expect(untracked?.board).toBeUndefined();

    const tracked = data.rows.find((row) => row.symbol === "600519.SH");
    expect(tracked).toMatchObject({
      name: "贵州茅台",
      industry: "白酒",
      board: "主板",
      price: 1513,
      pe: 21.6,
      pb: 6.84,
    });
  });

  it("filters numeric fields with gt / gte / lt / lte", async () => {
    const gt = await queryScreener(
      handle.db,
      request({ filters: [{ field: "changePercent", op: "gt", value: 0.01 }] }),
      { client: LIVE_CLIENT },
    );
    expect(dataOf(gt).matched).toBe(3);
    expect(symbolsOf(gt)).toEqual(["002594.SZ", "600519.SH", "688709.SH"]);

    const gte = await queryScreener(
      handle.db,
      request({ filters: [{ field: "changePercent", op: "gte", value: 0.04 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(gte)).toEqual(["002594.SZ", "688709.SH"]);

    const lt = await queryScreener(
      handle.db,
      request({ filters: [{ field: "changePercent", op: "lt", value: 0 }] }),
      { client: LIVE_CLIENT },
    );
    expect(dataOf(lt).matched).toBe(2);
    expect(symbolsOf(lt)).toEqual(["300750.SZ", "600000.SH"]);

    const lte = await queryScreener(
      handle.db,
      request({ filters: [{ field: "changePercent", op: "lte", value: 0.007442 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(lte)).toEqual(["000001.SZ", "300750.SZ", "600000.SH"]);
  });

  it("treats between as an inclusive range", async () => {
    const response = await queryScreener(
      handle.db,
      request({ filters: [{ field: "price", op: "between", value: 12.19, value2: 208 }] }),
      { client: LIVE_CLIENT },
    );
    // The 208.00 upper bound is included; 8.50 and 1,513 are outside.
    expect(symbolsOf(response)).toEqual(["000001.SZ", "002594.SZ", "688709.SH"]);
  });

  it("filters text fields with eq and in", async () => {
    const eq = await queryScreener(
      handle.db,
      request({ filters: [{ field: "industry", op: "eq", value: "白酒" }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(eq)).toEqual(["600519.SH"]);

    const inNumbers = await queryScreener(
      handle.db,
      request({ filters: [{ field: "pe", op: "in", value: [21.6, 4.49] }] }),
      { client: LIVE_CLIENT },
    );
    expect(dataOf(inNumbers).matched).toBe(2);

    const inSymbols = await queryScreener(
      handle.db,
      request({ filters: [{ field: "symbol", op: "in", value: ["600519.SH", "688709.SH"] }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(inSymbols)).toEqual(["600519.SH", "688709.SH"]);
  });

  it("matches contains case-insensitively on text fields", async () => {
    const byName = await queryScreener(
      handle.db,
      request({ filters: [{ field: "name", op: "contains", value: "银行" }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(byName)).toEqual(["000001.SZ", "600000.SH"]);

    const byBoard = await queryScreener(
      handle.db,
      request({ filters: [{ field: "board", op: "contains", value: "创" }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(byBoard)).toEqual(["300750.SZ"]);

    // Substring matching is case-insensitive for ASCII identity fields.
    expect(
      matchesScreenerFilter(
        { symbol: "abc.SH" },
        request({ filters: [{ field: "symbol", op: "contains", value: "ABC" }] }).filters[0]!,
      ),
    ).toBe(true);
  });

  it("excludes rows whose field is missing instead of treating it as 0", async () => {
    const everyPe = await queryScreener(
      handle.db,
      request({ filters: [{ field: "pe", op: "between", value: -1_000_000, value2: 1_000_000 }] }),
      { client: LIVE_CLIENT },
    );
    // Only the three rows that actually printed a P/E participate.
    expect(dataOf(everyPe).matched).toBe(3);
    expect(symbolsOf(everyPe)).toEqual(["000001.SZ", "600519.SH", "688709.SH"]);

    // A row with no pb never matches `pb < 1`, even though `undefined < 1` would
    // be falsy — this is the explicit missing-field rule.
    const cheapPb = await queryScreener(
      handle.db,
      request({ filters: [{ field: "pb", op: "lt", value: 1 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(cheapPb)).toEqual(["000001.SZ"]);
  });

  it("sorts with missing values last and a symbol tie-break", async () => {
    const response = await queryScreener(
      handle.db,
      request({ sort: { field: "pe", dir: "desc" } }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(response)).toEqual([
      "688709.SH",
      "600519.SH",
      "000001.SZ",
      "002594.SZ",
      "300750.SZ",
      "600000.SH",
    ]);
  });

  it("truncates rows with limit but keeps total/matched honest", async () => {
    const response = await queryScreener(handle.db, request({ limit: 2 }), { client: LIVE_CLIENT });
    const data = dataOf(response);
    expect(data.rows).toHaveLength(2);
    expect(data.matched).toBe(6);
    expect(data.total).toBe(6);
    expect(response.note).toContain("only the first 2");
  });

  it("filters on the vendor ratio metrics (turnoverRate / volumeRatio / amplitude / pct60 / pctYtd)", async () => {
    const turnover = await queryScreener(
      handle.db,
      request({ filters: [{ field: "turnoverRate", op: "gte", value: 0.007 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(turnover)).toEqual(["000001.SZ"]);

    const volumeRatio = await queryScreener(
      handle.db,
      request({ filters: [{ field: "volumeRatio", op: "lte", value: 0.9 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(volumeRatio)).toEqual(["000001.SZ"]);

    const amplitude = await queryScreener(
      handle.db,
      request({ filters: [{ field: "amplitude", op: "between", value: 0.02, value2: 0.031 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(amplitude)).toEqual(["000001.SZ", "600519.SH"]);

    const pct60 = await queryScreener(
      handle.db,
      request({ filters: [{ field: "pct60", op: "lt", value: 0 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(pct60)).toEqual(["600519.SH"]);

    const pctYtd = await queryScreener(
      handle.db,
      request({ filters: [{ field: "pctYtd", op: "gte", value: 0.08 }] }),
      { client: LIVE_CLIENT },
    );
    expect(symbolsOf(pctYtd)).toEqual(["600519.SH"]);
  });

  it("restricts the industry universe to locally classified instruments", async () => {
    const response = await queryScreener(handle.db, request({ universe: "industry:白酒" }), {
      client: LIVE_CLIENT,
    });
    const data = dataOf(response);
    expect(data.total).toBe(1);
    expect(data.rows).toEqual([
      expect.objectContaining({ symbol: "600519.SH", price: 1513, pe: 21.6 }),
    ]);

    const unknown = await queryScreener(handle.db, request({ universe: "industry:不存在的行业" }), {
      client: LIVE_CLIENT,
    });
    expect(unknown.status).toBe("unavailable");
  });

  it("uses the featured watchlist for anonymous callers", async () => {
    const response = await queryScreener(handle.db, request({ universe: "watchlist" }), {
      client: LIVE_CLIENT,
      userId: null,
    });
    const data = dataOf(response);
    expect(data.total).toBe(2);
    // Live prices overlay the stored baseline for the two watchlist symbols.
    expect(data.rows).toEqual([
      expect.objectContaining({ symbol: "000001.SZ", price: 12.19, pe: 4.49 }),
      expect.objectContaining({ symbol: "600519.SH", price: 1513, pe: 21.6 }),
    ]);
  });

  it("marks watchlist rows that had no live print and fell back to the stored close", async () => {
    // Only 600519.SH printed in this snapshot: 000001.SZ keeps its stored close.
    const response = await queryScreener(handle.db, request({ universe: "watchlist" }), {
      client: snapshotClient(LIVE_QUOTES.slice(0, 1)),
      userId: null,
    });
    const data = dataOf(response);
    expect(data.source).toBe("live");
    expect(data.total).toBe(2);
    expect(data.rows).toEqual([
      expect.objectContaining({ symbol: "000001.SZ", price: 9, changePercent: -0.1 }),
      expect.objectContaining({ symbol: "600519.SH", price: 1513, pe: 21.6 }),
    ]);
    expect(response.note).toContain("no live print");
  });

  it("uses the signed-in user's own watchlists", async () => {
    const response = await queryScreener(handle.db, request({ universe: "watchlist" }), {
      client: LIVE_CLIENT,
      userId: "user-screener",
    });
    const data = dataOf(response);
    expect(data.total).toBe(1);
    expect(data.rows[0]).toMatchObject({ symbol: "002594.SZ", price: 208, name: "比亚迪" });
  });

  it("drops malformed snapshot rows while keeping valid ones", () => {
    const rows = readLiveQuotes({
      quotes: [
        LIVE_QUOTES[0],
        { symbol: "000001.SZ", price: 12.19 },
        { symbol: "300750.SZ", price: 0, changePercent: -0.02 },
        { symbol: "600000.SH", price: 8.5, changePercent: -0.01 },
        "not-a-row",
      ],
    });
    expect(rows.map((row) => row.symbol)).toEqual(["600519.SH", "600000.SH"]);
  });
});

describe("stored fallback", () => {
  it("serves stored daily closes and reports the reduced field set", async () => {
    const response = await queryScreener(handle.db, request({}), { client: FAILING_CLIENT });
    const data = dataOf(response);
    expect(data.source).toBe("stored");
    expect(data.asOf).toBe(LATEST_BAR_DATE);
    // cn equity rows only: the index and the US listing are not part of it.
    expect(data.total).toBe(5);
    expect(data.fieldsAvailable).toEqual([
      "symbol",
      "name",
      "industry",
      "board",
      "price",
      "changePercent",
      "volume",
    ]);
    expect(response.note).toContain("UPSTREAM_ERROR");
    expect(response.note).toContain("serving stored daily closes");

    const maotai = data.rows.find((row) => row.symbol === "600519.SH");
    expect(maotai).toMatchObject({ name: "贵州茅台", price: 110, changePercent: 0.1 });
    // The single-bar instrument keeps its price but has no change percent.
    const catl = data.rows.find((row) => row.symbol === "300750.SZ");
    expect(catl?.price).toBe(90);
    expect(catl?.changePercent).toBeUndefined();
  });

  it("returns matched=0 for a vendor-only condition and says why", async () => {
    const response = await queryScreener(
      handle.db,
      request({ filters: [{ field: "pe", op: "lt", value: 20 }] }),
      { client: FAILING_CLIENT },
    );
    expect(dataOf(response).matched).toBe(0);
    expect(response.note).toContain("pe");
    expect(response.note).toContain("cannot match");
  });

  it("still applies the filters the stored data can answer", async () => {
    const response = await queryScreener(
      handle.db,
      request({ filters: [{ field: "price", op: "gte", value: 100 }] }),
      { client: FAILING_CLIENT },
    );
    expect(symbolsOf(response)).toEqual(["002594.SZ", "600519.SH"]);
  });

  it("falls back when the snapshot payload carries no quotes", async () => {
    const response = await queryScreener(handle.db, request({}), {
      client: snapshotClient([]),
    });
    expect(dataOf(response).source).toBe("stored");
    expect(response.note).toContain("EMPTY_SNAPSHOT");
  });

  it("answers unavailable when neither the snapshot nor the store has data", async () => {
    const empty = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      const response = await queryScreener(empty.db, request({}), { client: FAILING_CLIENT });
      expect(response.status).toBe("unavailable");
      expect(response.data).toBeUndefined();
      expect(response.note).toContain("No stored cn instrument");
    } finally {
      await empty.close();
    }
  });
});

describe("POST /api/v1/screener/query", () => {
  it("serves the block without a shared cache and echoes universe/accounting", async () => {
    const response = await app.request("/api/v1/screener/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filters: [{ field: "marketCap", op: "gte", value: 500_000_000_000 }],
        limit: 10,
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as ScreenerResponse;
    const data = dataOf(body);
    expect(data.source).toBe("live");
    expect(data.universe).toBe("cn");
    expect(data.total).toBe(6);
    expect(data.matched).toBe(3);
    expect(data.rows.map((row) => row.symbol)).toEqual(["002594.SZ", "300750.SZ", "600519.SH"]);
  });

  it("accepts an empty body (defaults: cn universe, 50 rows)", async () => {
    const response = await app.request("/api/v1/screener/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    const data = dataOf((await response.json()) as ScreenerResponse);
    expect(data.rows).toHaveLength(6);
    expect(data.universe).toBe("cn");
  });

  it("rejects unknown fields, bad operator/field pairs and out-of-range limits with 400", async () => {
    const bodies = [
      { filters: [{ field: "eps", op: "gt", value: 1 }] },
      { filters: [{ field: "price", op: "between", value: 1 }] },
      { filters: [{ field: "pe", op: "contains", value: "2" }] },
      { filters: [{ field: "name", op: "gt", value: 1 }] },
      { filters: [{ field: "pe", op: "in", value: [] }] },
      { filters: [{ field: "pe", op: "gt", value: 1, value2: 2 }] },
      { limit: 201 },
      { limit: 0 },
      { universe: "us" },
      { universe: "industry:" },
    ];
    for (const body of bodies) {
      const response = await app.request("/api/v1/screener/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status, JSON.stringify(body)).toBe(400);
      const error = (await response.json()) as { error: { code: string } };
      expect(error.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("documents the operation bilingually in OpenAPI", async () => {
    const english = (await (await app.request("/openapi.json?lang=en")).json()) as {
      paths: Record<string, { post?: { operationId?: string; tags?: string[] } }>;
      tags?: Array<{ name: string }>;
    };
    const operation = english.paths["/api/v1/screener/query"]?.post;
    expect(operation?.operationId).toBe("screenStocks");
    expect(operation?.tags).toContain("screener");
    expect(english.tags?.some((tag) => tag.name === "screener")).toBe(true);

    const chinese = (await (await app.request("/openapi.json?lang=zh")).json()) as {
      paths: Record<string, { post?: { summary?: string } }>;
    };
    expect(chinese.paths["/api/v1/screener/query"]?.post?.summary).toContain("选股");
  });
});

describe("MCP screen_stocks", () => {
  it("is advertised with read+external effects and the REST filter schema", () => {
    const tool = findTool("screen_stocks");
    expect(tool).toBeDefined();
    expect(tool?.effects).toEqual(["read", "external"]);
    expect(tool?.description).toContain("Returns");
    expect(tool?.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    const properties = tool?.inputSchema.properties as Record<string, unknown>;
    expect(properties).toHaveProperty("filters");
    expect(properties).toHaveProperty("universe");
    expect(
      tool?.schema.safeParse({ filters: [{ field: "eps", op: "gt", value: 1 }] }).success,
    ).toBe(false);
  });

  it("runs the same engine as the REST route", async () => {
    const tool = findTool("screen_stocks");
    if (tool === undefined) throw new Error("screen_stocks tool missing");
    const result = (await tool.handle(
      { filters: [{ field: "changePercent", op: "gt", value: 0.01 }] },
      {
        db: handle.db,
        cache,
        locale: "en",
        version: "test",
        requestId: "req-1",
        userId: null,
        logger,
        rest: async () => {
          throw new Error("screen_stocks must not bridge through REST");
        },
      },
    )) as ScreenerResponse;
    const data = dataOf(result);
    expect(data.source).toBe("live");
    expect(data.total).toBe(6);
    expect(data.rows.map((row) => row.symbol)).toEqual(["002594.SZ", "600519.SH", "688709.SH"]);
  });
});
