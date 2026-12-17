import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle, insertCandles, upsertInstrument } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { TtlCache } from "../../lib/cache";
import type { InstrumentProfileClient } from "../instrument-profile";
import {
  announcementWindow,
  configureInstrumentProfileClient,
  getInstrumentProfile,
  PROFILE_HISTORY_BARS,
} from "../instrument-profile";

/**
 * Tests for the aggregated symbol profile.
 *
 * No network: the interface layer is a structural fake and storage is a
 * throwaway in-memory SQLite handle. The dev API on :4000 is not touched.
 */

const DAY_MS = 86_400_000;
/** Frozen clock: the disclosure window and the quote fallback derive from it. */
const NOW_MS = Date.UTC(2026, 11, 3, 2, 0, 0);
const HISTORY_END = Date.UTC(2026, 10, 30);

const SHARES_OUTSTANDING = 1_256_197_800;
const QUOTE_PAYLOAD = {
  symbol: "600519.SH",
  name: "贵州茅台",
  open: 1477.02,
  prevClose: 1481.78,
  price: 1485,
  high: 1490.5,
  low: 1472.11,
  volume: 3_214_500,
  amount: 4_771_000_000,
  date: "2026-12-03",
  time: "15:00:00",
};

const logger = pino({ level: "silent" });

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown;

interface FakeClient extends InstrumentProfileClient {
  calls: FakeCall[];
}

/** Structural fake of `DatasourceClient.run`; a thrown `Error` is rethrown. */
function createFakeClient(handlers: Partial<Record<string, Handler>>): FakeClient {
  const calls: FakeCall[] = [];
  return {
    calls,
    async run(id, params = {}) {
      calls.push({ id, params });
      const handler = handlers[id];
      if (!handler) throw new Error(`unexpected endpoint "${id}"`);
      const value = handler(params);
      if (value instanceof Error) throw value;
      return { data: value };
    },
  };
}

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });

  const maotai = await upsertInstrument(handle.db, {
    symbol: "600519.SH",
    name: "贵州茅台",
    market: "cn",
    exchange: "SSE",
    board: "主板",
    currency: "CNY",
    assetClass: "equity",
    sector: "主要消费",
    country: "CN",
    sharesOutstanding: SHARES_OUTSTANDING,
    lotSize: 100,
    priceLimitPct: 0.1,
    description: "白酒龙头企业",
  });

  await upsertInstrument(handle.db, {
    symbol: "300999.SZ",
    name: "无人区",
    market: "cn",
    exchange: "SZSE",
    currency: "CNY",
    assetClass: "equity",
    sector: null,
    country: "CN",
    sharesOutstanding: null,
    lotSize: 100,
    priceLimitPct: 0.2,
    description: null,
  });

  await upsertInstrument(handle.db, {
    symbol: "AAPL",
    name: "Apple Inc.",
    market: "us",
    exchange: "NASDAQ",
    currency: "USD",
    assetClass: "equity",
    sector: "Technology",
    country: "US",
    sharesOutstanding: 15_000_000_000,
    lotSize: 1,
    priceLimitPct: null,
    description: null,
  });

  // 260 bars, deliberately shaped so the 250-bar window is observable:
  // the 10 oldest bars carry a high/low the window must exclude.
  const bars = Array.from({ length: 260 }, (_, index) => {
    const close = 1_000 + index;
    const inWindow = index >= 260 - PROFILE_HISTORY_BARS;
    return {
      instrumentId: maotai.id,
      interval: "1d" as const,
      ts: new Date(HISTORY_END - (259 - index) * DAY_MS),
      open: close - 5,
      high: inWindow ? close + 10 : 2_000,
      low: inWindow ? close - 20 : 500,
      close,
      volume: 1_000 + index,
    };
  });
  await insertCandles(handle.db, bars);

  app = createApp({
    db: handle.db,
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
}, 120_000);

afterAll(async () => {
  configureInstrumentProfileClient(null);
  await handle.close();
});

function announcementsPayload(total = 6) {
  return {
    total,
    announcements: Array.from({ length: total }, (_, index) => ({
      title: `公告 ${index + 1}`,
      publishedAt: `2026-11-${String(20 - index).padStart(2, "0")}`,
      url: index === 0 ? "https://static.cninfo.com.cn/finalpage/2026-11-20/1.PDF" : null,
    })),
  };
}

describe("getInstrumentProfile", () => {
  it("assembles every block from the fake interface client and the in-memory database", async () => {
    const client = createFakeClient({
      "quote.snapshot.cn": () => QUOTE_PAYLOAD,
      "cn.equity.announcements": () => announcementsPayload(),
    });

    const profile = await getInstrumentProfile(handle.db, "600519.SH", {
      client,
      now: () => NOW_MS,
    });

    expect(profile.instrument).toEqual({
      symbol: "600519.SH",
      name: "贵州茅台",
      market: "cn",
      exchange: "SSE",
      sector: "主要消费",
      assetClass: "equity",
      currency: "CNY",
      lotSize: 100,
      priceLimitPct: 0.1,
      description: "白酒龙头企业",
    });

    expect(profile.quote.status).toBe("ok");
    expect(profile.quote.data).toEqual({
      open: 1477.02,
      prevClose: 1481.78,
      price: 1485,
      high: 1490.5,
      low: 1472.11,
      volume: 3_214_500,
      amount: 4_771_000_000,
      // 15:00 Asia/Shanghai normalised to UTC.
      timestamp: "2026-12-03T07:00:00.000Z",
    });

    expect(profile.history.status).toBe("ok");
    expect(profile.history.data?.lastClose).toBe(1_259);
    expect(profile.history.data?.changePct).toBeCloseTo(1 / 1_258, 12);
    // The 250-bar window excludes the 10 oldest bars (high 2000 / low 500).
    expect(profile.history.data?.high52w).toBe(1_269);
    expect(profile.history.data?.low52w).toBe(990);

    expect(profile.stats.status).toBe("ok");
    expect(profile.stats.data?.marketCap).toBeCloseTo(SHARES_OUTSTANDING * 1485, 0);

    expect(profile.announcements.status).toBe("ok");
    expect(profile.announcements.data).toHaveLength(5);
    expect(profile.announcements.data?.[0]).toEqual({
      title: "公告 1",
      publishedAt: "2026-11-20",
      url: "https://static.cninfo.com.cn/finalpage/2026-11-20/1.PDF",
    });
    // A null vendor link is omitted, not serialised as `url: null`.
    expect(profile.announcements.data?.[1]).not.toHaveProperty("url");

    const announcementCall = client.calls.find((call) => call.id === "cn.equity.announcements");
    expect(announcementCall?.params).toMatchObject({
      symbol: "600519.SH",
      orgId: "gssh0600519",
      pageSize: 5,
      page: 1,
      ...announcementWindow(NOW_MS),
    });
    expect(client.calls.filter((call) => call.id === "quote.snapshot.cn")).toHaveLength(1);
    expect(client.calls.some((call) => call.id === "cn.equity.quote_biying")).toBe(false);
  });

  it("degrades only the quote block when the upstream quote fails", async () => {
    const client = createFakeClient({
      "quote.snapshot.cn": () =>
        new DatasourceError("http_error", "sina answered 502", { httpStatus: 502 }),
      "cn.equity.announcements": () => announcementsPayload(),
    });

    const profile = await getInstrumentProfile(handle.db, "600519.SH", {
      client,
      now: () => NOW_MS,
    });

    expect(profile.quote.status).toBe("unavailable");
    expect(profile.quote.data).toBeUndefined();
    expect(profile.quote.note).toContain("http_error");

    // The other blocks are unaffected.
    expect(profile.history.status).toBe("ok");
    expect(profile.stats.status).toBe("ok");
    expect(profile.announcements.status).toBe("ok");
    expect(profile.announcements.data).toHaveLength(5);
    // Market cap falls back to the newest stored close, and says so.
    expect(profile.stats.data?.marketCap).toBeCloseTo(SHARES_OUTSTANDING * 1_259, 0);
    expect(profile.stats.note).toContain("last stored close");
  });

  it("degrades announcements with a note when no CNINFO orgId can be derived", async () => {
    const client = createFakeClient({
      "quote.snapshot.cn": () => ({ ...QUOTE_PAYLOAD, symbol: "AAPL" }),
      "cn.equity.announcements": () => {
        throw new Error("announcements must not be called without an orgId");
      },
    });

    const profile = await getInstrumentProfile(handle.db, "AAPL", {
      client,
      now: () => NOW_MS,
    });

    expect(profile.announcements.status).toBe("unavailable");
    expect(profile.announcements.data).toBeUndefined();
    expect(profile.announcements.note).toContain("organisation id");
    expect(client.calls.some((call) => call.id === "cn.equity.announcements")).toBe(false);
    // A US symbol has no stored candles in this fixture: history degrades too,
    // but the request still resolves.
    expect(profile.history.status).toBe("unavailable");
    expect(profile.quote.status).toBe("ok");
  });

  it("falls back cleanly with no stored history and no shares outstanding", async () => {
    const client = createFakeClient({
      "quote.snapshot.cn": () => ({ ...QUOTE_PAYLOAD, symbol: "300999.SZ", price: 12.34 }),
      "cn.equity.announcements": () => ({ total: 0, announcements: [] }),
    });

    const profile = await getInstrumentProfile(handle.db, "300999.SZ", {
      client,
      now: () => NOW_MS,
    });

    expect(profile.history.status).toBe("unavailable");
    expect(profile.history.data).toBeUndefined();
    expect(profile.history.note).toContain("No stored daily bars");
    expect(profile.stats.status).toBe("unavailable");
    expect(profile.stats.note).toContain("Shares outstanding");
    // A derived CNINFO orgId that matches nothing is reported as degraded: the
    // vendor's internal id may differ (measured: 300750.SZ → `GD165627`).
    expect(profile.announcements.status).toBe("unavailable");
    expect(profile.announcements.data).toBeUndefined();
    expect(profile.announcements.note).toContain("orgId");
  });

  it("builds an ad-hoc profile for a valid but untracked code", async () => {
    // 全市场覆盖：`instruments` 只有几百只，但任意合法 A 股代码都要能打开页面。
    const client = createFakeClient({
      "quote.snapshot.cn": () => ({
        ...QUOTE_PAYLOAD,
        symbol: "000536.SZ",
        price: 4.37,
        pe: 18.2,
        pb: 1.4,
        marketCap: 12_087_563_349,
        floatMarketCap: 9_000_000_000,
        turnoverRate: 0.031,
        amplitude: 0.052,
        time: "2026-12-07T15:00:00+08:00",
      }),
      "equity.daily.cn": () => ({
        symbol: "000536.SZ",
        bars: Array.from({ length: 40 }, (_, index) => ({
          date: `2026-10-${String(index + 1).padStart(2, "0")}`,
          open: 4 + index * 0.01,
          high: 4.2 + index * 0.01,
          low: 3.9 + index * 0.01,
          close: 4.1 + index * 0.01,
          volume: 1_000_000,
        })),
      }),
      "equity.universe.cn": () => ({
        total: 1,
        symbols: [{ symbol: "000536.SZ", name: "华映科技" }],
      }),
    });

    const profile = await getInstrumentProfile(handle.db, "000536.SZ", {
      client,
      now: () => NOW_MS,
    });
    expect(profile.tracked).toBe(false);
    expect(profile.instrument.symbol).toBe("000536.SZ");
    expect(profile.instrument.name).toBe("华映科技");
    expect(profile.instrument.market).toBe("cn");
    expect(profile.instrument.exchange).toBe("SZSE");
    expect(profile.instrument.assetClass).toBe("equity");
    expect(profile.history.status).toBe("ok");
    expect(profile.announcements.status).toBe("unavailable");
  });
});

describe("GET /api/v1/instruments/{symbol}/profile", () => {
  it("serves the aggregated profile over HTTP", async () => {
    const client = createFakeClient({
      "quote.snapshot.cn": () => QUOTE_PAYLOAD,
      "cn.equity.announcements": () => announcementsPayload(),
    });
    configureInstrumentProfileClient(client);
    try {
      const response = await app.request("/api/v1/instruments/600519.SH/profile");
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        instrument: { symbol: string };
        quote: { status: string; data?: { price: number } };
        history: { status: string; data?: { lastClose: number } };
        stats: { status: string; data?: { marketCap: number } };
        announcements: { status: string; data?: unknown[] };
      };
      expect(body.instrument.symbol).toBe("600519.SH");
      expect(body.quote.status).toBe("ok");
      expect(body.quote.data?.price).toBe(1485);
      expect(body.history.status).toBe("ok");
      expect(body.history.data?.lastClose).toBe(1_259);
      expect(body.stats.data?.marketCap).toBeCloseTo(SHARES_OUTSTANDING * 1485, 0);
      expect(body.announcements.data).toHaveLength(5);
    } finally {
      configureInstrumentProfileClient(null);
    }
  });

  it("serves the vendor valuation fields over HTTP", async () => {
    const client = createFakeClient({
      "cn.equity.announcements": () => announcementsPayload(),
      "quote.snapshot.cn": () => ({
        ...QUOTE_PAYLOAD,
        pe: 22,
        pb: 6.97,
        turnoverRate: 0.0046,
        amplitude: 0.0308,
        marketCap: 1_891_373_462_313,
        floatMarketCap: 1_891_373_462_313,
      }),
    });
    configureInstrumentProfileClient(client);
    try {
      const response = await app.request("/api/v1/instruments/600519.SH/profile");
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        stats: {
          status: string;
          data?: { pe?: number; pb?: number; turnoverRate?: number; marketCapSource?: string };
        };
      };
      expect(body.stats).toMatchObject({
        status: "ok",
        data: { pe: 22, pb: 6.97, turnoverRate: 0.0046, marketCapSource: "vendor" },
      });
    } finally {
      configureInstrumentProfileClient(null);
    }
  });

  it("returns 200 with a degraded block instead of a 500", async () => {
    const client = createFakeClient({
      "quote.snapshot.cn": () => new DatasourceError("timeout", "snapshot timed out"),
      "cn.equity.announcements": () => announcementsPayload(),
    });
    configureInstrumentProfileClient(client);
    try {
      const response = await app.request("/api/v1/instruments/600519.SH/profile");
      expect(response.status).toBe(200);
      const body = (await response.json()) as { quote: { status: string; note?: string } };
      expect(body.quote.status).toBe("unavailable");
      expect(body.quote.note).toContain("timeout");
    } finally {
      configureInstrumentProfileClient(null);
    }
  });

  it("returns a typed 404 for a non A-share symbol", async () => {
    const response = await app.request("/api/v1/instruments/ABC.XY/profile");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.requestId).toBeTruthy();
  });

  it("publishes the path in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    const paths = document.paths ?? {};
    const path = paths["/api/v1/instruments/{symbol}/profile"];
    expect(path).toBeDefined();
    expect(path?.get?.operationId).toBe("getInstrumentProfile");
    const schema = path?.get?.responses?.["200"]?.content?.["application/json"]?.schema as
      | { properties?: Record<string, unknown> }
      | undefined;
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual([
      "announcements",
      "history",
      "instrument",
      "quote",
      "stats",
      "tracked",
    ]);
  });
});
