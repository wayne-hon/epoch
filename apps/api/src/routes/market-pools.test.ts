import { latestPoolDay } from "@epoch/core";
import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { configureMarketDatasourceClient, type MarketDatasourceClient } from "./market";

/**
 * Route-level tests for the degradable pool and sector blocks.
 *
 * No network: the interface layer is a structural fake
 * (`configureMarketDatasourceClient`), exactly like `routes/instruments-depth.test.ts`.
 * Storage is an in-memory SQLite handle because the app factory requires the
 * dependency; these routes never read it.
 */

const logger = pino({ level: "silent" });

const POOL_ROWS = [
  {
    symbol: "000555.SZ",
    name: "神州信息",
    price: 11.8,
    changePercent: 0.0997204113,
    amount: 208_107_290,
    turnoverRate: 0.0180899632,
    boardCount: 2,
    firstSealTime: "09:25:00",
    lastSealTime: "09:25:00",
    sealAmount: 251_135_860,
    brokenCount: 0,
  },
  {
    symbol: "002226.SZ",
    name: "江南化工",
    price: 7.46,
    changePercent: 0.100294981,
    amount: 1_422_989_248,
    turnoverRate: 0.0720102358,
    boardCount: 2,
  },
];

const SECTOR_CATALOG = {
  level: "primary",
  count: 2,
  rows: [
    { code: "GN玻璃", name: "GN玻璃" },
    { code: "000809", name: "000809" },
  ],
};

const SECTOR_CONSTITUENTS = {
  level: "detail",
  sector: "GN玻璃",
  count: 2,
  rows: [
    { symbol: "000012.SZ", name: "南玻Ａ" },
    { symbol: "600207.SH", name: "安彩高科" },
  ],
};

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown;

function fakeClient(handlers: Partial<Record<string, Handler>>): MarketDatasourceClient & {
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

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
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
  configureMarketDatasourceClient(null);
  await handle.close();
});

beforeEach(() => {
  configureMarketDatasourceClient(null);
});

describe("GET /api/v1/market/pools", () => {
  it("serves one pool through equity.pool.cn and keeps the requested date", async () => {
    const client = fakeClient({ "equity.pool.cn": () => ({ rows: POOL_ROWS }) });
    configureMarketDatasourceClient(client);

    const response = await app.request("/api/v1/market/pools?pool=limit_up&date=2026-12-04");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { pool: string; date: string; rows: unknown[] };
      note?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.data?.pool).toBe("limit_up");
    expect(body.data?.date).toBe("2026-12-04");
    expect(body.data?.rows).toEqual(POOL_ROWS);
    expect(client.calls).toEqual([
      { id: "equity.pool.cn", params: { pool: "limit_up", date: "2026-12-04" } },
    ]);
  });

  it("defaults to the most recently opened session", async () => {
    const client = fakeClient({ "equity.pool.cn": () => ({ rows: POOL_ROWS }) });
    configureMarketDatasourceClient(client);

    const response = await app.request("/api/v1/market/pools?pool=limit_down");
    expect(response.status).toBe(200);
    expect(client.calls[0]?.params).toEqual({ pool: "limit_down", date: latestPoolDay() });
  });

  it("reports an empty pool as unavailable, not as ok with zero rows", async () => {
    configureMarketDatasourceClient(fakeClient({ "equity.pool.cn": () => ({ rows: [] }) }));

    const response = await app.request("/api/v1/market/pools?pool=broken&date=2026-12-05");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; data?: unknown; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.data).toBeUndefined();
    expect(body.note).toContain("No broken pool rows for 2026-12-05");
  });

  it("degrades when the capability fails (never a 5xx)", async () => {
    configureMarketDatasourceClient(
      fakeClient({
        "equity.pool.cn": () => new DatasourceError("upstream_blocked", "no licence"),
      }),
    );

    const response = await app.request("/api/v1/market/pools?pool=strong&date=2026-12-04");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("upstream_blocked");
  });

  it("rejects an unknown pool and a malformed date with the shared 400 envelope", async () => {
    for (const query of ["pool=suspended", "pool=limit_up&date=2026-12-32"]) {
      const response = await app.request(`/api/v1/market/pools?${query}`);
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("rejects a payload that does not match the row contract", async () => {
    configureMarketDatasourceClient(
      fakeClient({ "equity.pool.cn": () => ({ rows: [{ symbol: "600519.SH" }] }) }),
    );

    const response = await app.request("/api/v1/market/pools?pool=limit_up&date=2026-12-04");
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("validation");
  });
});

describe("GET /api/v1/market/sectors", () => {
  it("serves the board catalog through equity.sector.cn", async () => {
    const client = fakeClient({ "equity.sector.cn": () => SECTOR_CATALOG });
    configureMarketDatasourceClient(client);

    const response = await app.request("/api/v1/market/sectors?level=primary");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { level: string; count: number; rows: Array<{ code: string; name: string }> };
    };
    expect(body.status).toBe("ok");
    expect(body.data).toEqual(SECTOR_CATALOG);
    expect(client.calls).toEqual([{ id: "equity.sector.cn", params: { level: "primary" } }]);
  });

  it("serves one board's constituents when a sector is given", async () => {
    const client = fakeClient({ "equity.sector.cn": () => SECTOR_CONSTITUENTS });
    configureMarketDatasourceClient(client);

    const response = await app.request(
      "/api/v1/market/sectors?level=detail&sector=GN%E7%8E%BB%E7%92%83",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { level: string; sector: string; rows: Array<{ symbol: string }> };
    };
    expect(body.status).toBe("ok");
    expect(body.data?.rows.map((row) => row.symbol)).toEqual(["000012.SZ", "600207.SH"]);
    expect(client.calls).toEqual([
      { id: "equity.sector.cn", params: { level: "detail", sector: "GN玻璃" } },
    ]);
  });

  it("rejects level=detail without a sector and a sector on level=primary", async () => {
    for (const query of ["level=detail", "level=primary&sector=GN%E7%8E%BB%E7%92%83"]) {
      const response = await app.request(`/api/v1/market/sectors?${query}`);
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("degrades when the capability fails", async () => {
    configureMarketDatasourceClient(
      fakeClient({
        "equity.sector.cn": () => new DatasourceError("network_error", "upstream down"),
      }),
    );

    const response = await app.request("/api/v1/market/sectors?level=primary");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("network_error");
  });
});

describe("OpenAPI contract for the new market routes", () => {
  it("documents both operations", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/api/v1/market/pools"]?.get?.operationId).toBe("getMarketPools");
    expect(document.paths["/api/v1/market/sectors"]?.get?.operationId).toBe("getMarketSectors");
  });
});
