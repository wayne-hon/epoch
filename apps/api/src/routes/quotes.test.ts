import { DatasourceError } from "@epoch/datasource";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { configureQuotesDatasourceClient, type QuotesDatasourceClient } from "./quotes";

/**
 * Route-level tests for `GET /api/v1/quotes` (batch realtime snapshot).
 *
 * No network: the interface layer is a structural fake
 * (`configureQuotesDatasourceClient`), exactly like `routes/market-pools.test.ts`.
 * Storage is an in-memory SQLite handle because the app factory requires the
 * dependency; this route never reads it.
 */

const logger = pino({ level: "silent" });

const QUOTE_600519 = {
  symbol: "600519.SH",
  price: 1513,
  prevClose: 1485,
  change: 28,
  changePercent: 0.018855,
  open: 1489.88,
  high: 1518.51,
  low: 1472.8,
  volume: 5_751_546,
  amount: 8_658_151_400,
  time: "2026-12-04T15:30:10+08:00",
};

const QUOTE_000001 = {
  symbol: "000001.SZ",
  price: 12.19,
  prevClose: 12.1,
  change: 0.09,
  changePercent: 0.007438,
  open: 12.09,
  high: 12.2,
  low: 11.92,
  volume: 153_325_541,
  amount: 1_849_947_000,
  time: "2026-12-04T15:30:00+08:00",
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

describe("GET /api/v1/quotes", () => {
  it("serves a batch through quote.batch.cn and orders quotes like the request", async () => {
    const client = fakeClient({
      "quote.batch.cn": () => ({ quotes: [QUOTE_600519, QUOTE_000001] }),
    });
    configureQuotesDatasourceClient(client);

    const response = await app.request("/api/v1/quotes?symbols=000001.SZ,600519.SH");
    expect(response.status).toBe(200);
    // Realtime data must never be stored by a browser/proxy cache.
    expect(response.headers.get("cache-control")).toBe("no-store");

    const body = (await response.json()) as {
      status: string;
      data?: { quotes: Array<{ symbol: string }>; asOf: string; skipped?: number };
      note?: string;
    };
    expect(body.status).toBe("ok");
    // The vendor answered in its own order; the route re-orders to `symbols`.
    expect(body.data?.quotes.map((quote) => quote.symbol)).toEqual(["000001.SZ", "600519.SH"]);
    expect(body.data?.asOf).toBeTruthy();
    expect(new Date(body.data?.asOf ?? "").toString()).not.toBe("Invalid Date");
    expect(body.data?.quotes[0]).toEqual(QUOTE_000001);
    expect(body.data?.skipped).toBeUndefined();
    expect(body.note).toBeUndefined();
    // One capability call for the whole batch — never one call per symbol.
    expect(client.calls).toEqual([
      { id: "quote.batch.cn", params: { symbols: ["000001.SZ", "600519.SH"] } },
    ]);
  });

  it("normalises the query list (trim/upper-case/de-duplicate) before the call", async () => {
    const client = fakeClient({ "quote.batch.cn": () => ({ quotes: [QUOTE_600519] }) });
    configureQuotesDatasourceClient(client);

    const response = await app.request(
      "/api/v1/quotes?symbols=%20600519.sh%20,000001.SZ,600519.SH",
    );
    expect(response.status).toBe(200);
    expect(client.calls[0]?.params).toEqual({ symbols: ["600519.SH", "000001.SZ"] });
  });

  it("reports a partially answered batch as ok with the skipped count", async () => {
    configureQuotesDatasourceClient(
      fakeClient({ "quote.batch.cn": () => ({ quotes: [QUOTE_600519], skipped: 1 }) }),
    );

    const response = await app.request("/api/v1/quotes?symbols=600519.SH,000300.SH");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      data?: { quotes: unknown[]; skipped?: number };
      note?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.data?.quotes).toHaveLength(1);
    expect(body.data?.skipped).toBe(1);
    expect(body.note).toContain("no usable quote");
  });

  it("degrades to unavailable when no quote came back at all", async () => {
    configureQuotesDatasourceClient(
      fakeClient({ "quote.batch.cn": () => ({ quotes: [], skipped: 2 }) }),
    );

    const response = await app.request("/api/v1/quotes?symbols=000300.SH,000905.SH");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; data?: unknown; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.data).toBeUndefined();
    expect(body.note).toContain("No quote was returned");
    expect(body.note).toContain("2 upstream row(s) unusable");
  });

  it("degrades with the configuration hint when no credential is configured", async () => {
    configureQuotesDatasourceClient(
      fakeClient({
        "quote.batch.cn": () =>
          new DatasourceError("unknown_endpoint", "no runnable source for quote.batch.cn"),
      }),
    );

    const response = await app.request("/api/v1/quotes?symbols=600519.SH");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("BY_API_KEY");
    // The internal resolution text (and any upstream URL) never reaches the wire.
    expect(JSON.stringify(body)).not.toContain("no runnable source");
  });

  it("degrades an upstream failure with its classified code, never a 5xx", async () => {
    configureQuotesDatasourceClient(
      fakeClient({
        "quote.batch.cn": () => new DatasourceError("network_error", "upstream down"),
      }),
    );

    const response = await app.request("/api/v1/quotes?symbols=600519.SH");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("network_error");
  });

  it("degrades a payload that does not match the quote contract", async () => {
    configureQuotesDatasourceClient(
      fakeClient({ "quote.batch.cn": () => ({ quotes: [{ symbol: "600519.SH" }] }) }),
    );

    const response = await app.request("/api/v1/quotes?symbols=600519.SH");
    const body = (await response.json()) as { status: string; note?: string };
    expect(body.status).toBe("unavailable");
    expect(body.note).toContain("validation");
  });

  it("rejects more than 20 symbols with the shared 400 envelope", async () => {
    const symbols = Array.from({ length: 21 }, (_value, index) => `6000${index}`).join(",");
    const response = await app.request(`/api/v1/quotes?symbols=${symbols}`);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects a non-A-share symbol and an empty list with 400", async () => {
    for (const query of ["symbols=AAPL", "symbols=", "symbols=600519,,"]) {
      const response = await app.request(`/api/v1/quotes?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("documents the operation in the OpenAPI contract", async () => {
    const response = await app.request("/openapi.json");
    const document = (await response.json()) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/api/v1/quotes"]?.get?.operationId).toBe("listQuotes");
  });
});
