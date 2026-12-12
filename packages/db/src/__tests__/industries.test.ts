import { count } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { insertCandles } from "../repositories/candles";
import {
  countIndustryCoverage,
  countInstrumentIndustries,
  findInstrumentIndustry,
  listIndustryMarketRows,
  listInstrumentIndustries,
  upsertInstrumentIndustries,
} from "../repositories/industries";
import { upsertInstrument } from "../repositories/instruments";
import { instrumentIndustries } from "../schema/industries";

/**
 * Integration tests for the industry repository against a real migrated
 * in-memory SQLite database. No mocks: the point is to prove the upsert is
 * idempotent at the key level and that the one-query market snapshot joins
 * industries + the two newest daily closes without dropping unruly rows.
 */

const BASE_TS = Date.UTC(2026, 11, 1);
const DAY_MS = 86_400_000;

interface SeedInstrument {
  symbol: string;
  name: string;
  market: string;
  assetClass: "equity" | "index";
  exchange: "SSE" | "SZSE" | "BSE" | "NASDAQ";
  closes: number[];
}

const INSTRUMENTS: readonly SeedInstrument[] = [
  {
    symbol: "600519.SH",
    name: "贵州茅台",
    market: "cn",
    assetClass: "equity",
    exchange: "SSE",
    closes: [1500, 1510, 1520],
  },
  {
    symbol: "000001.SZ",
    name: "平安银行",
    market: "cn",
    assetClass: "equity",
    exchange: "SZSE",
    closes: [12],
  },
  {
    symbol: "000001.SH",
    name: "上证指数",
    market: "cn",
    assetClass: "index",
    exchange: "SSE",
    closes: [3600, 3610],
  },
  {
    symbol: "920319.BJ",
    name: "星昊医药",
    market: "cn",
    assetClass: "equity",
    exchange: "BSE",
    closes: [],
  },
  {
    symbol: "AAPL",
    name: "Apple",
    market: "us",
    assetClass: "equity",
    exchange: "NASDAQ",
    closes: [],
  },
];

const UPDATED_AT = new Date("2026-12-06T10:00:00.000Z");

describe("industry repository", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
    for (const seed of INSTRUMENTS) {
      const row = await upsertInstrument(db, {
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
        db,
        seed.closes.map((close, index) => ({
          instrumentId: row.id,
          interval: "1d" as const,
          ts: new Date(BASE_TS + index * DAY_MS),
          open: close,
          high: close,
          low: close,
          close,
          volume: 1_000 * (index + 1),
        })),
      );
    }
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  async function rowCount(): Promise<number> {
    const [row] = await db.select({ value: count() }).from(instrumentIndustries);
    return Number(row?.value ?? 0);
  }

  it("writes an assignment and reads it back in ISO shape", async () => {
    await upsertInstrumentIndustries(db, [
      {
        symbol: "600519.SH",
        industry: "食品饮料",
        industryCode: "sw_spyl",
        subIndustry: null,
        source: "biying:hszg",
        updatedAt: UPDATED_AT,
      },
    ]);

    const row = await findInstrumentIndustry(db, "600519.SH");
    expect(row).toEqual({
      symbol: "600519.SH",
      industry: "食品饮料",
      industryCode: "sw_spyl",
      subIndustry: null,
      source: "biying:hszg",
      updatedAt: "2026-12-06T10:00:00.000Z",
    });
    await expect(findInstrumentIndustry(db, "000001.SZ")).resolves.toBeNull();
  });

  it("upserts by symbol: rerunning updates the assignment instead of adding a row", async () => {
    const before = await rowCount();
    await upsertInstrumentIndustries(db, [
      {
        symbol: "600519.SH",
        industry: "白酒",
        industryCode: "sw_bj",
        subIndustry: "白酒Ⅱ",
        source: "biying:hszg",
        updatedAt: new Date("2026-12-07T10:00:00.000Z"),
      },
    ]);

    expect(await rowCount()).toBe(before);
    const row = await findInstrumentIndustry(db, "600519.SH");
    expect(row).toMatchObject({
      industry: "白酒",
      industryCode: "sw_bj",
      subIndustry: "白酒Ⅱ",
      updatedAt: "2026-12-07T10:00:00.000Z",
    });
  });

  it("defaults updatedAt and tolerates an empty batch", async () => {
    expect(await upsertInstrumentIndustries(db, [])).toBe(0);
    await upsertInstrumentIndustries(db, [
      {
        symbol: "000001.SZ",
        industry: "银行",
        industryCode: "sw_yh",
        source: "biying:hszg",
      },
    ]);
    const row = await findInstrumentIndustry(db, "000001.SZ");
    expect(row?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(await countInstrumentIndustries(db)).toBe(2);
    expect((await listInstrumentIndustries(db)).map((entry) => entry.symbol)).toEqual([
      "000001.SZ",
      "600519.SH",
    ]);
  });

  it("counts coverage against the market's whole instrument catalog", async () => {
    await expect(countIndustryCoverage(db, "cn")).resolves.toEqual({
      covered: 2,
      total: 4,
      industries: 2,
    });
    await expect(countIndustryCoverage(db, "us")).resolves.toEqual({
      covered: 0,
      total: 1,
      industries: 0,
    });
  });

  it("reads each instrument with its industry and two newest daily closes in one query", async () => {
    const rows = await listIndustryMarketRows(db, "cn");
    expect(rows.map((row) => row.symbol)).toEqual([
      "000001.SH",
      "000001.SZ",
      "600519.SH",
      "920319.BJ",
    ]);

    const maotai = rows.find((row) => row.symbol === "600519.SH");
    expect(maotai).toMatchObject({
      name: "贵州茅台",
      assetClass: "equity",
      industry: "白酒",
      industryCode: "sw_bj",
      subIndustry: "白酒Ⅱ",
    });
    expect(maotai?.close).toBe(1520);
    expect(maotai?.prevClose).toBe(1510);
    expect(maotai?.volume).toBe(3_000);
    expect(maotai?.ts).toBe(BASE_TS + 2 * DAY_MS);

    // One bar only: the previous close is genuinely absent, not 0.
    const pingan = rows.find((row) => row.symbol === "000001.SZ");
    expect(pingan).toMatchObject({ industry: "银行", close: 12, prevClose: null });

    // No industry row: industry stays null (the map groups it as 其他 later).
    const xinghao = rows.find((row) => row.symbol === "920319.BJ");
    expect(xinghao).toMatchObject({ industry: null, industryCode: null, ts: null, close: null });

    // Index rows are part of the market snapshot; the map decides what to do.
    expect(rows.find((row) => row.symbol === "000001.SH")?.assetClass).toBe("index");
  });
});
