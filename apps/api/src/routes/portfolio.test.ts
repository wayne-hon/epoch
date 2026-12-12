import type { Auth } from "@epoch/auth";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";

/**
 * HTTP tests for the portfolio snapshot surface.
 *
 * They drive the real app against a migrated in-memory SQLite database, so the
 * route wiring, zod validation and the repository upsert semantics are proven
 * together: `201` on a new day, `200` when a day is corrected in place, `400` for
 * invalid contract data and `404` when no snapshot exists yet.
 */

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
    name: string;
    nav: number;
    cash: number;
    positions: Array<{
      symbol: string;
      weight: number;
      shares?: number;
      marketValue?: number;
    }>;
    note: string | null;
    createdAt: string;
  };
}

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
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

async function createSnapshot(
  body: Record<string, unknown>,
): Promise<{ response: Response; snapshot: SnapshotBody["snapshot"] }> {
  const response = await app.request("/api/v1/portfolio/snapshots", post(body));
  const parsed = (await response.json()) as SnapshotBody;
  return { response, snapshot: parsed.snapshot };
}

describe("POST /api/v1/portfolio/snapshots", () => {
  it("creates a snapshot (201) and corrects the same day in place (200)", async () => {
    const first = await createSnapshot({
      asOf: "2026-06-30",
      name: "main",
      nav: 1_000_000,
      cash: 50_000,
      positions: [
        { symbol: " 600519.sh ", weight: 0.4, shares: 200, marketValue: 370_000 },
        { symbol: "300750.SZ", weight: 0.3 },
      ],
      note: "mid-year close",
    });

    expect(first.response.status).toBe(201);
    expect(first.snapshot.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.snapshot.asOf).toBe("2026-06-30");
    expect(first.snapshot.name).toBe("main");
    expect(first.snapshot.nav).toBe(1_000_000);
    expect(first.snapshot.cash).toBe(50_000);
    expect(first.snapshot.note).toBe("mid-year close");
    // Symbols are canonicalized on write.
    expect(first.snapshot.positions).toEqual([
      { symbol: "600519.SH", weight: 0.4, shares: 200, marketValue: 370_000 },
      { symbol: "300750.SZ", weight: 0.3 },
    ]);
    expect(first.snapshot.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const corrected = await createSnapshot({
      asOf: "2026-06-30",
      name: "main",
      nav: 1_010_000,
      cash: 45_000,
      positions: [{ symbol: "600519.SH", weight: 0.45 }],
      note: "corrected close",
    });

    expect(corrected.response.status).toBe(200);
    expect(corrected.snapshot.id).toBe(first.snapshot.id);
    expect(corrected.snapshot.nav).toBe(1_010_000);
    expect(corrected.snapshot.positions).toEqual([{ symbol: "600519.SH", weight: 0.45 }]);
    // The correction keeps recording when the day first arrived.
    expect(corrected.snapshot.createdAt).toBe(first.snapshot.createdAt);
  });

  it("defaults asOf to today and name to the default book", async () => {
    const { response, snapshot } = await createSnapshot({ nav: 10_000, positions: [] });
    expect(response.status).toBe(201);
    expect(snapshot.asOf).toBe(new Date().toISOString().slice(0, 10));
    expect(snapshot.name).toBe("main");
    expect(snapshot.cash).toBe(0);
    expect(snapshot.positions).toEqual([]);
  });

  it("400s for an invalid body", async () => {
    for (const body of [
      { nav: 1_000 }, // positions are required
      { nav: -1, positions: [] },
      { nav: 1_000, cash: -1, positions: [] },
      { nav: 1_000, asOf: "30/06/2026", positions: [] },
      { nav: 1_000, positions: [{ symbol: "", weight: 0.5 }] },
      { nav: 1_000, positions: [{ symbol: "600519.SH", weight: 1.5 }] },
      { nav: 1_000, name: "   ", positions: [] },
    ]) {
      const response = await app.request("/api/v1/portfolio/snapshots", post(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      const parsed = (await response.json()) as { error: { code: string } };
      expect(parsed.error.code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("GET /api/v1/portfolio/snapshots/latest", () => {
  it("404s before any snapshot exists", async () => {
    // A fresh database proves the "no portfolio data" answer: the team must see
    // this as a missing book, not as an empty one it can size against.
    const empty = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    const config = {
      version: "test",
      apiUrl: "http://localhost:4000",
      webOrigin: "http://localhost:3000",
      trustedOrigins: ["http://localhost:3000"],
    };
    const emptyApp = createApp({
      db: empty.db,
      cache: new TtlCache(),
      auth: null,
      config,
      logger,
    });
    try {
      const response = await emptyApp.request("/api/v1/portfolio/snapshots/latest");
      expect(response.status).toBe(404);
      const parsed = (await response.json()) as { error: { code: string } };
      expect(parsed.error.code).toBe("NOT_FOUND");
    } finally {
      await empty.close();
    }
  });

  it("returns the newest snapshot across books", async () => {
    // A far-future fixed day keeps the assertion independent of today's date (a
    // snapshot created with the default `asOf` is dated today).
    await createSnapshot({
      asOf: "2099-01-01",
      name: "satellite",
      nav: 75_000,
      positions: [{ symbol: "300750.SZ", weight: 1 }],
    });

    const response = await app.request("/api/v1/portfolio/snapshots/latest");
    expect(response.status).toBe(200);
    const body = (await response.json()) as SnapshotBody;
    expect(body.snapshot.asOf).toBe("2099-01-01");
    expect(body.snapshot.name).toBe("satellite");
  });

  it("filters by book name and 404s for an unknown book", async () => {
    await createSnapshot({
      asOf: "2026-07-03",
      name: "side-book",
      nav: 20_000,
      positions: [{ symbol: "000001.SH", weight: 0.9 }],
    });

    const named = await app.request("/api/v1/portfolio/snapshots/latest?name=side-book");
    expect(named.status).toBe(200);
    expect(((await named.json()) as SnapshotBody).snapshot.name).toBe("side-book");

    const missing = await app.request("/api/v1/portfolio/snapshots/latest?name=no-such-book");
    expect(missing.status).toBe(404);
    const parsed = (await missing.json()) as { error: { code: string } };
    expect(parsed.error.code).toBe("NOT_FOUND");
  });
});

describe("GET /api/v1/portfolio/snapshots", () => {
  it("lists snapshots newest first and validates the limit", async () => {
    const listed = await app.request("/api/v1/portfolio/snapshots?limit=100");
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { snapshots: SnapshotBody["snapshot"][] };
    expect(body.snapshots.length).toBeGreaterThanOrEqual(3);
    const dates = body.snapshots.map((snapshot) => snapshot.asOf);
    expect([...dates].sort().reverse()).toEqual(dates);

    const limited = await app.request("/api/v1/portfolio/snapshots?limit=2");
    expect(limited.status).toBe(200);
    expect(
      ((await limited.json()) as { snapshots: SnapshotBody["snapshot"][] }).snapshots,
    ).toHaveLength(2);

    for (const query of ["limit=0", "limit=101", "limit=abc"]) {
      const response = await app.request(`/api/v1/portfolio/snapshots?${query}`);
      expect(response.status, query).toBe(400);
    }
  });
});

describe("portfolio snapshot auth policy", () => {
  it("requires a session for writes when auth is configured and keeps reads public", async () => {
    const denied = await authApp.request(
      "/api/v1/portfolio/snapshots",
      post({
        nav: 1_000,
        positions: [],
      }),
    );
    expect(denied.status).toBe(401);
    const parsed = (await denied.json()) as { error: { code: string } };
    expect(parsed.error.code).toBe("UNAUTHORIZED");

    const read = await authApp.request("/api/v1/portfolio/snapshots/latest");
    expect(read.status).toBe(200);
  });

  it("documents the portfolio endpoints in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/portfolio/snapshots");
    expect(document.paths).toHaveProperty("/api/v1/portfolio/snapshots/latest");
  });
});
