import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { configureQuotesDatasourceClient, type QuotesDatasourceClient } from "./quotes";

/**
 * Route-level tests for `GET /api/v1/index/quotes` (realtime index snapshot).
 *
 * No network: the interface layer is a structural fake
 * (`configureQuotesDatasourceClient`, shared with `/quotes`), exactly like
 * `routes/quotes.test.ts`. Storage is an in-memory SQLite handle because the app
 * factory requires the dependency; this route never reads it.
 */

const logger = pino({ level: "silent" });

const QUOTE_000001 = {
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

const QUOTE_399001 = {
  symbol: "399001.SZ",
  price: 11_035.2,
  prevClose: 11_120.5,
  change: -85.3,
  changePercent: -0.00767,
  open: 11_120,
  high: 11_140.1,
  low: 11_010.7,
  volume: 48_000_000_000,
  amount: 610_000_000_000,
  time: "2026-12-04T15:00:07+08:00",
};

const QUOTE_399006 = {
  symbol: "399006.SZ",
  price: 2_290.5,
  prevClose: 2_300.1,
  change: -9.6,
  changePercent: -0.00417,
  open: 2_301,
  high: 2_305,
  low: 2_285.1,
  volume: 30_000_000_000,
  amount: 300_000_000_000,
  time: "2026-12-04T15:00:05+08:00",
};

/**
 * The certified spare's shape: price fields only, **no** change and no clock
 * (Tencent's index line feed). The route must derive the change and keep the
 * row without a `time`, i.e. as a cached snapshot.
 */
const TENCENT_SHAPE = {
  symbol: "000001.SH",
  name: "上证指数",
  price: 3618.69,
  prevClose: 3664.02,
  open: 3685.62,
  high: 3685.62,
  low: 3607.62,
};

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown;

function fakeClient(handlers: Partial<Record<string, Handler>>): QuotesDatasourceClient & {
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

/** Per-symbol handler from a symbol → payload map; unknown symbols fail. */
function bySymbol(payloads: Record<string, unknown>): Handler {
  return (params) => {
    const symbol = String(params.symbol ?? "");
    const payload = payloads[symbol];
    if (payload === undefined) {
      return new DatasourceError("decode_error", `no fixture for ${symbol}`);
    }
    return payload;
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
  configureQuotesDatasourceClient(null);
  await handle.close();
});

beforeEach(() => {
  configureQuotesDatasourceClient(null);
});

describe("GET /api/v1/index/quotes", () => {
  it("serves each index through index.quote.cn in request order", async () => {
    const client = fakeClient({
      "index.quote.cn": bySymbol({
        "399001.SZ": QUOTE_399001,
        "000001.SH": QUOTE_000001,
      }),
    });
    configureQuotesDatasourceClient(client);

    const response = await app.request("/api/v1/index/quotes?symbols=000001.SH,399001.SZ");
    expect(response.status).toBe(200);
    // Realtime data must never be stored by a browser/proxy cache.
    expect(response.headers.get("cache-control")).toBe("no-store");

    const body = (await response.json()) as {
      status: string;
      data?: { quotes: Array<{ symbol: string; time?: string }>; asOf: string; skipped?: number };
      note?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.data?.quotes.map((quote) => quote.symbol)).toEqual(["000001.SH", "399001.SZ"]);
    // There is no batch upstream: one capability call per symbol.
    expect(client.calls).toEqual([
      { id: "index.quote.cn", params: { symbol: "000001.SH" } },
      { id: "index.quote.cn", params: { symbol: "399001.SZ" } },
    ]);
    // `asOf` is the freshest print clock (UTC), not the request clock.
    expect(body.data?.asOf).toBe(new Date("2026-12-04T15:00:07+08:00").toISOString());
    expect(body.data?.skipped).toBeUndefined();
    expect(body.note).toBeUndefined();
  });

  it("normalises the query list (trim/upper-case/de-duplicate) before the calls", async () => {
    const client = fakeClient({
      "index.quote.cn": bySymbol({ "000001.SH": QUOTE_000001 }),
    });
    configureQuotesDatasourceClient(client);

    const response = await app.request("/api/v1/index/quotes?symbols=%20000001.sh%20,000001.SH");
    expect(response.status).toBe(200);
    expect(client.calls).toEqual([{ id: "index.quote.cn", params: { symbol: "000001.SH" } }]);
  });

  it("reports a partially answered list as ok with skipped", async () => {
    configureQuotesDatasourceClient(
      fakeClient({
        "index.quote.cn": bySymbol({
          "000001.SH": QUOTE_000001,
          "399006.SZ": QUOTE_399006,
        }),
      }),
    );

    const response = await app.request(
      "/api/v1/index/quotes?symbols=000001.SH,399001.SZ,399006.SZ",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { quotes: unknown[]; skipped?: number };
      note?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.data?.quotes).toHaveLength(2);
    expect(body.data?.skipped).toBe(1);
    expect(body.note).toContain("1 requested index symbol(s)");
  });

  it("degrades to unavailable when no index quote came back at all", async () => {
    configureQuotesDatasourceClient(
      fakeClient({
        "index.quote.cn": () => new DatasourceError("network_error", "upstream down"),
      }),
    );

    const response = await app.request("/api/v1/index/quotes?symbols=000001.SH,399001.SZ");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { status: string; data?: unknown; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.data).toBeUndefined();
    expect(body.note).toContain("No index quote was returned");
    // The internal resolution text (and any upstream URL) never reaches the wire.
    expect(JSON.stringify(body)).not.toContain("upstream down");
  });

  it("derives change for a clock-less spare row and dates it at assembly time", async () => {
    configureQuotesDatasourceClient(
      fakeClient({ "index.quote.cn": bySymbol({ "000001.SH": TENCENT_SHAPE }) }),
    );

    const response = await app.request("/api/v1/index/quotes?symbols=000001.SH");
    const body = (await response.json()) as {
      status: string;
      data?: {
        quotes: Array<{
          price: number;
          prevClose: number;
          change: number;
          changePercent: number;
          time?: string;
        }>;
        asOf: string;
      };
    };
    expect(body.status).toBe("ok");
    const quote = body.data?.quotes[0];
    expect(quote?.price).toBe(3618.69);
    expect(quote?.change).toBeCloseTo(-45.33, 10);
    expect(quote?.changePercent).toBeCloseTo(-45.33 / 3664.02, 12);
    // No vendor clock: the row must stay a cached snapshot.
    expect(quote?.time).toBeUndefined();
    expect(new Date(body.data?.asOf ?? "").toString()).not.toBe("Invalid Date");
  });

  it("drops a payload that does not match the quote contract", async () => {
    configureQuotesDatasourceClient(
      fakeClient({ "index.quote.cn": () => ({ symbol: "000001.SH" }) }),
    );

    const response = await app.request("/api/v1/index/quotes?symbols=000001.SH");
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("No index quote was returned");
  });

  it("rejects bad symbol lists with the shared 400 envelope", async () => {
    for (const query of [
      "symbols=000001",
      "symbols=AAPL",
      "symbols=",
      "symbols=000001.SH,,399001.SZ",
      `symbols=${Array.from({ length: 11 }, (_value, index) => `0000${String(index).padStart(2, "0")}.SH`).join(",")}`,
    ]) {
      const response = await app.request(`/api/v1/index/quotes?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code, query).toBe("VALIDATION_ERROR");
    }
  });

  it("documents the operation in the OpenAPI contract", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/api/v1/index/quotes"]?.get?.operationId).toBe("listIndexQuotes");
  });
});
