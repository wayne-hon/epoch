import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import {
  configureInstrumentProfileClient,
  type InstrumentProfileClient,
} from "../services/instrument-profile";

/**
 * Route-level tests for the degradable order-book and minute-bar blocks.
 *
 * No network: the interface layer is a structural fake (`configureInstrumentProfileClient`),
 * exactly like `services/__tests__/instrument-profile.test.ts`. Storage is an
 * in-memory SQLite handle for the app itself; neither route reads it, but the
 * app factory requires the dependency.
 */

const logger = pino({ level: "silent" });

const DEPTH_PAYLOAD = {
  asks: [
    { price: 1513.66, volume: 100 },
    { price: 1513.96, volume: 100 },
  ],
  bids: [
    { price: 1513, volume: 500 },
    { price: 1512.44, volume: 200 },
  ],
  time: "2026-12-04T15:30:10+08:00",
  // The API contract strips interface-only fields.
  skipped: 0,
};

const MINUTE_PAYLOAD = {
  // The interface payload may omit the symbol (recovered from Response.url
  // live); the route fills it from the path parameter.
  interval: "5m",
  bars: [
    {
      time: "2026-12-04T14:50:00+08:00",
      open: 1512.45,
      high: 1513.85,
      low: 1511.01,
      close: 1513.12,
      volume: 261_000,
      amount: 394_756_563,
    },
  ],
};

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown;

function fakeClient(handlers: Partial<Record<string, Handler>>): InstrumentProfileClient & {
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  return {
    calls,
    async run(id, params = {}) {
      calls.push({ id, params });
      const handler = handlers[id];
      if (!handler) throw new Error(`unexpected endpoint/capability "${id}"`);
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
  configureInstrumentProfileClient(null);
  await handle.close();
});

beforeEach(() => {
  configureInstrumentProfileClient(null);
});

describe("GET /api/v1/instruments/{symbol}/depth", () => {
  it("selects Beijing depth and reports actual feed provenance", async () => {
    configureInstrumentProfileClient({
      run: async (id) => {
        expect(id).toBe("quote.depth.bse.cn");
        return { data: DEPTH_PAYLOAD, usedId: "cn.bse.depth_biying", degraded: false };
      },
    });
    const res = await app.request("/api/v1/instruments/920547.BJ/depth");
    expect(await res.json()).toMatchObject({
      status: "ok",
      usedId: "cn.bse.depth_biying",
      degraded: false,
    });
  });
  it("serves the normalised book through the quote.depth.cn capability", async () => {
    const client = fakeClient({ "quote.depth.cn": () => DEPTH_PAYLOAD });
    configureInstrumentProfileClient(client);

    const response = await app.request("/api/v1/instruments/600519.SH/depth");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { asks: unknown[]; bids: unknown[]; time: string };
      note?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.data).toEqual({
      asks: DEPTH_PAYLOAD.asks,
      bids: DEPTH_PAYLOAD.bids,
      time: DEPTH_PAYLOAD.time,
    });
    // The API calls the capability, not the vendor endpoint id.
    expect(client.calls).toEqual([{ id: "quote.depth.cn", params: { symbol: "600519.SH" } }]);
  });

  it("degrades to an unavailable block when the source fails (never a 5xx)", async () => {
    configureInstrumentProfileClient(
      fakeClient({
        "quote.depth.cn": () => new DatasourceError("upstream_blocked", "no licence"),
      }),
    );

    const response = await app.request("/api/v1/instruments/600519.SH/depth");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; data?: unknown; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.data).toBeUndefined();
    expect(body.note).toContain("upstream_blocked");
  });

  it("degrades a non-A-share symbol instead of inventing a book", async () => {
    configureInstrumentProfileClient(
      fakeClient({
        "quote.depth.cn": () => {
          throw new DatasourceError("invalid_params", "symbol must look like 600519.SH");
        },
      }),
    );

    const response = await app.request("/api/v1/instruments/AAPL/depth");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("invalid_params");
  });

  it("rejects a payload that does not match the depth contract", async () => {
    configureInstrumentProfileClient(
      fakeClient({ "quote.depth.cn": () => ({ asks: [], bids: [], time: "not-a-time" }) }),
    );

    const response = await app.request("/api/v1/instruments/600519.SH/depth");
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("validation");
  });
});

describe("GET /api/v1/instruments/{symbol}/minute-bars", () => {
  it("defaults to 5m/240 and resolves the equity.minute_bars.cn capability", async () => {
    const client = fakeClient({ "equity.minute_bars.cn": () => MINUTE_PAYLOAD });
    configureInstrumentProfileClient(client);

    const response = await app.request("/api/v1/instruments/600519.SH/minute-bars");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { symbol: string; interval: string; bars: unknown[] };
    };
    expect(body.status).toBe("ok");
    // The payload carries no symbol: the route fills it from the path.
    expect(body.data?.symbol).toBe("600519.SH");
    expect(body.data?.interval).toBe("5m");
    expect(body.data?.bars).toHaveLength(1);
    expect(client.calls).toEqual([
      {
        id: "equity.minute_bars.cn",
        params: { symbol: "600519.SH", interval: "5m", limit: 240 },
      },
    ]);
  });

  it("keeps the interval in the request for 15m/30m/60m", async () => {
    const client = fakeClient({
      "equity.minute_bars.cn": (params) => ({ ...MINUTE_PAYLOAD, interval: params.interval }),
    });
    configureInstrumentProfileClient(client);

    for (const interval of ["15m", "30m", "60m"] as const) {
      const response = await app.request(
        `/api/v1/instruments/600519.SH/minute-bars?interval=${interval}`,
      );
      const body = (await response.json()) as { status: string; data?: { interval: string } };
      expect(body.status).toBe("ok");
      expect(body.data?.interval).toBe(interval);
    }
  });

  it("does not silently display a different symbol or interval", async () => {
    for (const override of [{ symbol: "000001.SZ" }, { interval: "15m" }]) {
      configureInstrumentProfileClient(
        fakeClient({ "equity.minute_bars.cn": () => ({ ...MINUTE_PAYLOAD, ...override }) }),
      );
      const res = await app.request("/api/v1/instruments/600519.SH/minute-bars?interval=5m");
      expect(await res.json()).toMatchObject({ status: "unavailable" });
    }
  });
  it("uses the same vendor priority even for a long minute window", async () => {
    const client = fakeClient({ "equity.minute_bars.cn": () => MINUTE_PAYLOAD });
    configureInstrumentProfileClient(client);

    const response = await app.request(
      "/api/v1/instruments/600519.SH/minute-bars?interval=5m&limit=800",
    );
    expect(response.status).toBe(200);
    expect(client.calls).toEqual([
      {
        id: "equity.minute_bars.cn",
        params: { symbol: "600519.SH", interval: "5m", limit: 800 },
      },
    ]);
  });

  it("degrades the block when the whole chain fails", async () => {
    configureInstrumentProfileClient(
      fakeClient({
        "equity.minute_bars.cn": () => new DatasourceError("network_error", "upstream down"),
      }),
    );

    const response = await app.request("/api/v1/instruments/600519.SH/minute-bars");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("network_error");
  });

  it("rejects an unsupported interval with the shared 400 envelope", async () => {
    const response = await app.request("/api/v1/instruments/600519.SH/minute-bars?interval=7m");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("OpenAPI contract for the depth route", () => {
  it("documents the route with its operationId", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/api/v1/instruments/{symbol}/depth"]?.get?.operationId).toBe(
      "getInstrumentDepth",
    );
  });
});
