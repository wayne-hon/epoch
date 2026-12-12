import {
  createDatabase,
  type DatabaseHandle,
  insertCandles,
  schema,
  upsertInstrument,
  upsertInstrumentIndustries,
} from "@epoch/db";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { TtlCache } from "../../lib/cache";
import {
  breadthBucketOf,
  buildMarketMap,
  computeBreadth,
  getMarketMap,
  MARKET_MAP_CACHE_MS,
  OTHER_INDUSTRY,
  weightedChangePercent,
} from "../market-map";

/**
 * Service + route tests for the whole-market industry map
 * (`GET /api/v1/market/map`).
 *
 * Storage is a real migrated in-memory SQLite handle seeded with instruments,
 * daily bars and industry assignments, so grouping/breadth/leader are actual
 * repository reads. No datasource is involved: the map is a storage read by
 * design, and the tests pin that (`source: "stored"`, `asOf` = data date).
 */

const logger = pino({ level: "silent" });
const BASE_TS = Date.UTC(2026, 11, 3);
const DAY_MS = 86_400_000;
const LATEST_BAR_DATE = "2026-12-04";

interface SeedInstrument {
  symbol: string;
  name: string;
  market: "cn" | "us";
  assetClass: "equity" | "index";
  exchange: "SSE" | "SZSE" | "NASDAQ";
  closes: number[];
  volumes: number[];
}

/** Universe: 4 map nodes (2 with an industry), 2 unusable rows, 1 US row. */
const INSTRUMENTS: readonly SeedInstrument[] = [
  // 白酒: +10% on 100 shares.
  {
    symbol: "600519.SH",
    name: "贵州茅台",
    market: "cn",
    assetClass: "equity",
    exchange: "SSE",
    closes: [100, 110],
    volumes: [80, 100],
  },
  // 银行: −10% on 200 shares.
  {
    symbol: "000001.SZ",
    name: "平安银行",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [10, 9],
    volumes: [150, 200],
  },
  // No industry, +4% on 100 shares.
  {
    symbol: "002594.SZ",
    name: "比亚迪",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [200, 208],
    volumes: [90, 100],
  },
  // No industry (index), −1.3333% on 300 shares.
  {
    symbol: "000001.SH",
    name: "上证指数",
    market: "cn",
    assetClass: "index",
    exchange: "SSE",
    closes: [3600, 3552],
    volumes: [280, 300],
  },
  // Only one bar: no change percent can be computed → excluded.
  {
    symbol: "300750.SZ",
    name: "宁德时代",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [90],
    volumes: [50],
  },
  // No bars at all → excluded.
  {
    symbol: "600000.SH",
    name: "浦发银行",
    market: "cn",
    assetClass: "equity",
    exchange: "SSE",
    closes: [],
    volumes: [],
  },
  // Not a cn instrument → never on the map.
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

/** 600519.SH → 白酒, 000001.SZ → 银行; the rest deliberately unclassified. */
const INDUSTRIES = [
  { symbol: "600519.SH", industry: "白酒", industryCode: "sw_bj" },
  { symbol: "000001.SZ", industry: "银行", industryCode: "sw_yh" },
] as const;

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
}, 60_000);

afterAll(async () => {
  await handle.close();
});

beforeEach(() => {
  cache.invalidate();
});

describe("buildMarketMap aggregation", () => {
  it("groups by industry, orders groups by weight and ranks nodes by weight", async () => {
    const block = await buildMarketMap(handle.db);
    expect(block.status).toBe("ok");
    const data = block.data;
    if (data === undefined) throw new Error("expected map data");

    expect(data.source).toBe("stored");
    expect(data.asOf).toBe(LATEST_BAR_DATE);
    // total/breadth = every instrument with two closes (index included);
    // tiles = the equities only.
    expect(data.total).toBe(4);
    // The fixture has no share counts, so the stored path sizes by turnover
    // (close × volume) and says so — an honest basis beats an equal-weight grid.
    expect(data.weightBasis).toBe("amount");
    // Groups are ordered by their weight sum (the treemap area), then node count.
    expect(data.groups.map((group) => group.industry)).toEqual([OTHER_INDUSTRY, "白酒", "银行"]);

    const other = data.groups[0];
    // Index/ETF rows are not tiles (their vendor "market cap" is a
    // constituent sum that would dwarf every stock), so 其他 holds the equity.
    expect(other?.nodes.map((node) => node.symbol)).toEqual(["002594.SZ"]);
    expect(other?.changePercent).toBe(0.04);
    // Volume-weighted: (0.04×100 + (−0.013333)×300) / 400 ≈ 0, not the +1.33%
    // an equal-weight mean would produce.
    expect(
      weightedChangePercent([
        { changePercent: 0.04, weight: 100 },
        { changePercent: -0.013333, weight: 300 },
      ]),
    ).toBe(0);

    expect(data.groups[2]).toMatchObject({ industry: "银行", changePercent: -0.1 });
    expect(data.groups[1]).toMatchObject({ industry: "白酒", changePercent: 0.1 });
    expect(data.groups[1]?.nodes[0]).toEqual({
      symbol: "600519.SH",
      name: "贵州茅台",
      price: 110,
      changePercent: 0.1,
      amount: 11_000,
    });

    // `industries` mirrors the groups and names the strongest node as leader.
    expect(data.industries.map((industry) => industry.industry)).toEqual([
      OTHER_INDUSTRY,
      "白酒",
      "银行",
    ]);
    // The leader is the heaviest tile (the treemap's biggest block), not the
    // strongest mover.
    expect(data.industries[0]).toMatchObject({
      nodes: 1,
      leader: { symbol: "002594.SZ", changePercent: 0.04 },
    });
    expect(data.industries[0]?.changePercent).toBe(0.04);
    expect(data.industries[2]?.leader.symbol).toBe("000001.SZ");
  });

  it("sizes the stored map by reverse-derived market cap once shares exist", async () => {
    // The regression this guards: without caps the fallback drew a 3T bank like a
    // 30B small cap (equal squares) while the legend still claimed 总市值.
    const shares = 100_000_000;
    const symbols = ["600519.SH", "000001.SZ", "002594.SZ", "000001.SH"];
    try {
      for (const symbol of symbols) {
        await handle.db
          .update(schema.instruments)
          .set({ sharesOutstanding: shares })
          .where(eq(schema.instruments.symbol, symbol));
      }
      const block = await buildMarketMap(handle.db);
      const data = block.data;
      if (data === undefined) throw new Error("expected map data");
      expect(data.weightBasis).toBe("marketCap");
      const nodes = (data.groups ?? []).flatMap((group) => group.nodes);
      const maotai = nodes.find((node) => node.symbol === "600519.SH");
      // Market cap = shares × newest close (110), not the turnover (11,000).
      expect(maotai?.marketCap).toBe(110 * shares);
      expect(maotai?.amount).toBe(11_000);
    } finally {
      for (const symbol of symbols) {
        await handle.db
          .update(schema.instruments)
          .set({ sharesOutstanding: null })
          .where(eq(schema.instruments.symbol, symbol));
      }
    }
  });
  it("classifies every node into exactly one breadth bucket", async () => {
    const block = await buildMarketMap(handle.db);
    const breadth = block.data?.breadth;
    expect(breadth).toEqual({
      bins: [
        { bucket: "≤-7", count: 1 },
        { bucket: "-7~-5", count: 0 },
        { bucket: "-5~-3", count: 0 },
        { bucket: "-3~-1", count: 1 },
        { bucket: "-1~1", count: 0 },
        { bucket: "1~3", count: 0 },
        { bucket: "3~5", count: 1 },
        { bucket: "5~7", count: 0 },
        { bucket: "≥7", count: 1 },
      ],
      up: 2,
      down: 2,
      flat: 0,
    });
    // The nine bins partition the map: their total equals `total`.
    expect(breadth?.bins.reduce((sum, bin) => sum + bin.count, 0)).toBe(block.data?.total);
  });

  it("is monotone over the bucket boundaries (percent semantics, no gaps)", () => {
    const cases: Array<[number, string]> = [
      [-0.2, "≤-7"],
      [-0.07, "≤-7"],
      [-0.0699, "-7~-5"],
      [-0.05, "-7~-5"],
      [-0.0499, "-5~-3"],
      [-0.03, "-5~-3"],
      [-0.0299, "-3~-1"],
      [-0.01, "-3~-1"],
      [-0.0099, "-1~1"],
      [0, "-1~1"],
      [0.0099, "-1~1"],
      [0.01, "1~3"],
      [0.0299, "1~3"],
      [0.03, "3~5"],
      [0.0499, "3~5"],
      [0.05, "5~7"],
      [0.0699, "5~7"],
      [0.07, "≥7"],
      [0.2, "≥7"],
    ];
    for (const [changePercent, bucket] of cases) {
      expect(breadthBucketOf(changePercent), String(changePercent)).toBe(bucket);
    }
    // Nine buckets, one node each, plus the three direction counts.
    expect(computeBreadth(cases.map(([changePercent]) => ({ changePercent })))).toMatchObject({
      up: 9,
      down: 9,
      flat: 1,
    });
  });

  it("drops instruments without two usable closes and says so in the note", async () => {
    const block = await buildMarketMap(handle.db);
    expect(block.note).toContain("2 cn instrument(s) had fewer than two usable daily closes");
    expect(block.note).toContain("1 index/ETF instrument(s) are excluded from the tiles");
    expect(block.note).toContain("1 map node(s) have no industry classification");
    const symbols = block.data?.groups.flatMap((group) => group.nodes.map((node) => node.symbol));
    expect(symbols).not.toContain("300750.SZ");
    expect(symbols).not.toContain("600000.SH");
  });

  it("returns unavailable (not an empty ok) when storage has no daily closes", async () => {
    const empty = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      const block = await buildMarketMap(empty.db);
      expect(block).toMatchObject({ status: "unavailable" });
      expect(block.data).toBeUndefined();
      expect(block.note).toContain("No stored daily close pair");
    } finally {
      await empty.close();
    }
  });
});

describe("market map cache", () => {
  it("serves the cached block for 60s and recomputes after it expires", async () => {
    let nowMs = Date.parse("2026-12-05T00:00:00.000Z");
    const clockCache = new TtlCache(() => nowMs);

    const first = await getMarketMap(handle.db, clockCache);
    expect(first.data?.industries.map((entry) => entry.industry)).toContain(OTHER_INDUSTRY);

    // A storage change inside the TTL window must not be visible yet.
    await upsertInstrumentIndustries(handle.db, [
      {
        symbol: "002594.SZ",
        industry: "汽车",
        industryCode: "sw_qc",
        source: "biying:hszg",
      },
    ]);
    const cached = await getMarketMap(handle.db, clockCache);
    expect(cached.data?.industries.map((entry) => entry.industry)).not.toContain("汽车");

    nowMs += MARKET_MAP_CACHE_MS + 1;
    const refreshed = await getMarketMap(handle.db, clockCache);
    expect(refreshed.data?.industries.map((entry) => entry.industry)).toContain("汽车");
  });
});

describe("GET /api/v1/market/map", () => {
  it("serves the map block and its 60s cache header", async () => {
    const response = await app.request("/api/v1/market/map?universe=cn");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");

    const body = (await response.json()) as {
      status: string;
      data?: {
        asOf: string;
        source: string;
        total: number;
        groups: Array<{ industry: string }>;
        breadth: { bins: unknown[]; up: number };
        industries: unknown[];
      };
    };
    expect(body.status).toBe("ok");
    expect(body.data?.source).toBe("stored");
    expect(body.data?.asOf).toBe(LATEST_BAR_DATE);
    expect(body.data?.total).toBe(4);
    expect(body.data?.groups.map((group) => group.industry)).toContain("白酒");
    expect(body.data?.breadth.bins).toHaveLength(9);
    expect(body.data?.breadth.up).toBe(2);
  });

  it("defaults universe to cn and rejects any other universe with the shared 400", async () => {
    // `universe` is optional → the default `cn` answers 200.
    expect((await app.request("/api/v1/market/map")).status).toBe(200);

    for (const query of ["universe=us", "universe=hk", "universe=cn,hk"]) {
      const response = await app.request(`/api/v1/market/map?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("answers 200 + unavailable when storage is empty", async () => {
    const empty = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      const emptyApp = createApp({
        db: empty.db,
        cache: new TtlCache(),
        auth: null,
        config: {
          version: "test",
          apiUrl: "http://localhost:4000",
          webOrigin: "http://localhost:3000",
          trustedOrigins: ["http://localhost:3000"],
        },
        logger,
      });
      const response = await emptyApp.request("/api/v1/market/map?universe=cn");
      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string; note?: string };
      expect(body.status).toBe("unavailable");
      expect(body.note).toContain("No stored daily close pair");
    } finally {
      await empty.close();
    }
  });

  it("documents the operation in the OpenAPI contract", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/api/v1/market/map"]?.get?.operationId).toBe("getMarketMap");
  });
});
