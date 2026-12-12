import type { Auth } from "@epoch/auth";
import { createDatabase, type DatabaseHandle, insertCandles, upsertInstrument } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";

/**
 * HTTP tests for the point-in-time snapshot surface and the `asOf` passthrough
 * on `/research/validate`.
 *
 * The fixture covers two `cn` equities with 400 daily bars each plus a `us`
 * equity, so the default universe can be proven to mean "all cn equities" rather
 * than "whatever the store holds". Bars are ingested *now*, and the as-of day is
 * today, so every row is observable by the cut-off: the snapshot, not the clock,
 * is what decides PIT here.
 */

const DAY_MS = 86_400_000;
const START = Date.UTC(2024, 0, 2);
const BAR_COUNT = 400;
/** Ingestion happens "now"; the as-of day must therefore be today. */
const TODAY = new Date().toISOString().slice(0, 10);

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;
/** Snapshots created by the POST suite, reused by the validate suite. */
let first: SnapshotBody;
let single: SnapshotBody;

const logger = pino({ level: "silent" });
const JSON_HEADERS = { "content-type": "application/json" };
const post = (body: unknown) => ({
  method: "POST" as const,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

/** Auth stub with no session: proves writes are gated when auth is configured. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

interface SnapshotBody {
  snapshot: {
    id: string;
    asOf: string;
    universeHash: string;
    symbolsCount: number;
    barCount: number;
    symbols: string[];
    note: string | null;
    createdAt: string;
  };
  created: boolean;
}

function barSeries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ts: new Date(START + index * DAY_MS),
    open: 100,
    high: 101,
    low: 99,
    close: 100 + index * 0.01,
    volume: 200_000,
  }));
}

async function ingest(symbol: string, exchange: string) {
  const row = await upsertInstrument(handle.db, {
    symbol,
    name: symbol,
    market: "cn",
    exchange,
    board: "主板",
    currency: "CNY",
    assetClass: "equity",
    country: "CN",
    lotSize: 100,
    priceLimitPct: 0.1,
  });
  await insertCandles(
    handle.db,
    barSeries(BAR_COUNT).map((bar) => ({
      instrumentId: row.id,
      interval: "1d" as const,
      ...bar,
    })),
  );
  return row;
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await ingest("600519.SH", "SSE");
  await ingest("000001.SZ", "SZSE");
  // A us equity proves the default universe is the cn equity book, not "all".
  await upsertInstrument(handle.db, {
    symbol: "AAPL",
    name: "Apple",
    market: "us",
    exchange: "NASDAQ",
    currency: "USD",
    assetClass: "equity",
    lotSize: 1,
  });

  const config = {
    version: "test",
    apiUrl: "http://localhost:4000",
    webOrigin: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  };
  app = createApp({ db: handle.db, cache: new TtlCache(), auth: null, config, logger });
  authApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: noSessionAuth,
    config,
    logger,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("POST /api/v1/research/snapshots", () => {
  it("freezes the default cn-equity universe for the day (201)", async () => {
    const response = await app.request("/api/v1/research/snapshots", post({ asOf: TODAY }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as SnapshotBody;

    expect(body.created).toBe(true);
    expect(body.snapshot.asOf).toBe(TODAY);
    expect(body.snapshot.symbols).toEqual(["000001.SZ", "600519.SH"]);
    expect(body.snapshot.symbolsCount).toBe(2);
    // 400 bars per cn equity, counted up to and including the as-of day.
    expect(body.snapshot.barCount).toBe(BAR_COUNT * 2);
    expect(body.snapshot.universeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.snapshot.note).toBeNull();
    expect(body.snapshot.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    first = body;
  });

  it("deduplicates the same (asOf, universe) with 200 and the original row", async () => {
    const response = await app.request("/api/v1/research/snapshots", post({ asOf: TODAY }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as SnapshotBody;
    expect(body.created).toBe(false);
    expect(body.snapshot.id).toBe(first.snapshot.id);
  });

  it("accepts an explicit subset universe and stores its note", async () => {
    const response = await app.request(
      "/api/v1/research/snapshots",
      post({
        asOf: TODAY,
        symbols: ["600519.SH"],
        note: "  single-name freeze  ",
      }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as SnapshotBody;
    expect(body.snapshot.symbols).toEqual(["600519.SH"]);
    expect(body.snapshot.symbolsCount).toBe(1);
    expect(body.snapshot.barCount).toBe(BAR_COUNT);
    expect(body.snapshot.note).toBe("single-name freeze");
    // A different universe is a different content address.
    expect(body.snapshot.universeHash).not.toBe(first.snapshot.universeHash);
    single = body;
  });

  it("404s for a symbol the store does not know", async () => {
    const response = await app.request(
      "/api/v1/research/snapshots",
      post({ asOf: TODAY, symbols: ["999999.SH"] }),
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.message).toContain("999999.SH");
  });

  it("400s for an invalid body (bad date, empty symbol list, bad note)", async () => {
    for (const body of [
      { asOf: "03/12/2026" },
      { asOf: TODAY, symbols: [] },
      { asOf: TODAY, note: "x".repeat(501) },
    ]) {
      const response = await app.request("/api/v1/research/snapshots", post(body));
      expect(response.status).toBe(400);
      const parsed = (await response.json()) as { error: { code: string } };
      expect(parsed.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("requires a session when auth is configured", async () => {
    const response = await authApp.request(
      "/api/v1/research/snapshots",
      post({ asOf: TODAY, symbols: ["600519.SH"], note: "gate" }),
    );
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNAUTHORIZED");
    expect(single.snapshot.symbolsCount).toBe(1);
  });
});

describe("GET /api/v1/research/snapshots", () => {
  it("lists snapshots newest first, filtered by day", async () => {
    const response = await app.request(`/api/v1/research/snapshots?asOf=${TODAY}&limit=10`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { snapshots: SnapshotBody["snapshot"][] };
    expect(body.snapshots).toHaveLength(2);
    expect(body.snapshots.map((snapshot) => snapshot.asOf)).toEqual([TODAY, TODAY]);
    const created = body.snapshots.map((snapshot) => snapshot.createdAt);
    expect([...created].sort().reverse()).toEqual(created);

    const limited = await app.request("/api/v1/research/snapshots?limit=1");
    const limitedBody = (await limited.json()) as { snapshots: unknown[] };
    expect(limitedBody.snapshots).toHaveLength(1);

    // A day nobody froze is an empty list, not an error.
    const missing = await app.request("/api/v1/research/snapshots?asOf=1999-01-04");
    expect(missing.status).toBe(200);
    expect(((await missing.json()) as { snapshots: unknown[] }).snapshots).toEqual([]);
  });

  it("400s for a bad limit or date", async () => {
    expect((await app.request("/api/v1/research/snapshots?limit=0")).status).toBe(400);
    expect((await app.request("/api/v1/research/snapshots?asOf=nope")).status).toBe(400);
  });

  it("stays public when auth is configured (evidence, not secrets)", async () => {
    const response = await authApp.request("/api/v1/research/snapshots?limit=5");
    expect(response.status).toBe(200);
  });

  it("appears in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/research/snapshots");
  });
});

describe("POST /api/v1/research/validate · asOf", () => {
  it("echoes the snapshot and measures PIT from the store, not config", async () => {
    const response = await app.request(
      "/api/v1/research/validate",
      post({
        symbol: "600519.SH",
        asOf: TODAY,
        fastPeriods: [10],
        slowPeriods: [30],
        folds: 4,
        calibrate: false,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      report: {
        window: { bars: number };
        dataQuality: { pointInTime: boolean; asOf: string | null; warnings: string[] };
        gates: Array<{ id: string; checks: Array<{ label: string; passed: boolean }> }>;
      };
      snapshot?: { asOf: string; universeHash: string; barCount: number };
    };

    expect(body.report.window.bars).toBe(BAR_COUNT);
    // Bars were ingested today, before today's as-of close, and a snapshot
    // exists for today: this is the only case the API may call PIT.
    expect(body.report.dataQuality.pointInTime).toBe(true);
    expect(body.report.dataQuality.asOf).toBe(`${TODAY}T23:59:59.999Z`);
    expect(body.snapshot?.asOf).toBe(TODAY);
    // Two universes were frozen for today, so the route's "newest snapshot of
    // the day" may legitimately be either; what must hold is that the echoed
    // hash and coverage numbers belong to the same frozen record.
    expect([
      { universeHash: first.snapshot.universeHash, barCount: BAR_COUNT * 2 },
      { universeHash: single.snapshot.universeHash, barCount: BAR_COUNT },
    ]).toContainEqual({
      universeHash: body.snapshot?.universeHash,
      barCount: body.snapshot?.barCount,
    });

    const gate01 = body.report.gates.find((gate) => gate.id === "code");
    const pit = gate01?.checks.find((check) => check.label === "数据 PIT");
    expect(pit?.passed).toBe(true);
  });

  it("400s for an asOf that is not a calendar date", async () => {
    const response = await app.request(
      "/api/v1/research/validate",
      post({ symbol: "600519.SH", asOf: "2026-02-30" }),
    );
    expect(response.status).toBe(400);
  });

  it("omits the snapshot field when the run is not pinned", async () => {
    const response = await app.request(
      "/api/v1/research/validate",
      post({
        symbol: "600519.SH",
        fastPeriods: [10],
        slowPeriods: [30],
        folds: 4,
        calibrate: false,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { report: unknown; snapshot?: unknown };
    expect(body.snapshot).toBeUndefined();
  });
});
