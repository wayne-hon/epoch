import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtinEndpoints,
  createDatasourceClient,
  type DatasourceClient,
  TtlCache as DatasourceTtlCache,
  type EndpointDefinition,
  EndpointRegistry,
  type FetchLike,
  type FetchResponseLike,
  isSupplemental,
  type ProbeResult,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import {
  configureDatasource,
  configureDatasourceRateLimits,
  DATASOURCE_RATE_LIMITS,
  type DatasourceProbeRunner,
} from "./datasource";

/**
 * Offline tests for `/api/v1/datasource`.
 *
 * The datasource client is injected with a fixture transport, so these tests
 * never touch the network — they prove the HTTP contract (status codes, tier
 * gating, caching, validation, probe summary) rather than vendor behaviour.
 * Live behaviour lives in `docs/data/probe-report.json`.
 */

const SZSE_MONTH_LIST = {
  data: [
    { zrxh: 7, jybz: "0", jyrq: "2025-11-01" },
    { zrxh: 1, jybz: "0", jyrq: "2025-11-02" },
    { zrxh: 2, jybz: "1", jyrq: "2025-11-03" },
    { zrxh: 3, jybz: "1", jyrq: "2025-11-04" },
  ],
};

const SSE_PUBLIC_FILE = {
  dateTx: "2025-11-20",
  fileContents: [
    "一、有价格涨跌幅限制的日收盘价格涨幅偏离值达到7%的前五只证券:",
    " 1、A股",
    "    (1)  600881      亚泰集团      10.50%       215150438           46165.52",
  ],
};

const PROBE_REPORT = {
  generatedAt: "2026-12-03T14:13:03.264Z",
  note: "fixture report",
  probes: [
    {
      id: "cn.calendar.trade_dates",
      status: "ok",
      latencyMs: 45,
      httpStatus: 200,
      schemaOk: true,
      rows: 30,
      checkedAt: "2026-12-03T14:12:54.881Z",
    },
    {
      id: "cn.calendar.trade_dates",
      status: "ok",
      latencyMs: 187,
      httpStatus: 200,
      schemaOk: true,
      rows: 30,
      checkedAt: "2026-12-03T14:12:54.072Z",
    },
    {
      id: "cn.equity.daily",
      status: "failed",
      latencyMs: 126,
      httpStatus: null,
      schemaOk: true,
      rows: 0,
      error: 'Endpoint "cn.equity.daily" transport failed: fetch failed',
      errorCode: "network_error",
      checkedAt: "2026-12-03T14:13:03.263Z",
    },
  ],
  summary: {
    rows: [
      {
        id: "cn.calendar.trade_dates",
        samples: 2,
        ok: 2,
        degraded: 0,
        failed: 0,
        successRate: 1,
        p50LatencyMs: 45,
        p95LatencyMs: 187,
        lastStatus: "ok",
        recommendedTier: "certified",
      },
      {
        id: "cn.equity.daily",
        samples: 1,
        ok: 0,
        degraded: 0,
        failed: 1,
        successRate: 0,
        p50LatencyMs: 126,
        p95LatencyMs: 126,
        lastStatus: "failed",
        recommendedTier: "blocked",
      },
    ],
    totals: { endpoints: 2, samples: 3, ok: 2, degraded: 0, failed: 1 },
  },
};

function jsonResponse(payload: unknown): FetchResponseLike {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

/** Fixture transport: answers by upstream family; records call count. */
function fixtureTransport(): { fetchImpl: FetchLike; calls: () => number } {
  let calls = 0;
  const fetchImpl: FetchLike = async (url) => {
    calls += 1;
    if (url.includes("monthList")) return jsonResponse(SZSE_MONTH_LIST);
    if (url.includes("showTradePublicFile")) {
      return {
        ...jsonResponse(null),
        text: async () => `cb(${JSON.stringify(SSE_PUBLIC_FILE)});`,
      };
    }
    throw new Error(`unexpected upstream URL in test: ${url}`);
  };
  return { fetchImpl, calls: () => calls };
}

function failingTransport(): FetchLike {
  return async () => {
    throw new Error("fetch failed");
  };
}

const logger = pino({ level: "silent" });
const reportDir = mkdtempSync(join(tmpdir(), "epoch-datasource-"));
const reportPath = join(reportDir, "probe-report.json");
writeFileSync(reportPath, JSON.stringify(PROBE_REPORT), "utf8");

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let registry: EndpointRegistry;
let transport: ReturnType<typeof fixtureTransport>;
let client: DatasourceClient;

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

// Every test gets its own registry, cache and fixture transport: cache-hit and
// tier-application assertions must not depend on what an earlier test did.
beforeEach(() => {
  registry = new EndpointRegistry();
  registerBuiltinEndpoints(registry);
  transport = fixtureTransport();
  client = createDatasourceClient({
    registry,
    fetchImpl: transport.fetchImpl,
    cache: new DatasourceTtlCache(),
  });
  configureDatasource({ client, probeReportPath: reportPath });
  configureDatasourceRateLimits();
});

afterAll(async () => {
  await handle.close();
  rmSync(reportDir, { recursive: true, force: true });
});

interface ErrorBody {
  error: { code: string; message: string; requestId?: string; details?: unknown };
}

describe("GET /api/v1/datasource/interfaces", () => {
  it("lists the registered catalog with tiers", async () => {
    const response = await app.request("/api/v1/datasource/interfaces");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      interfaces: Array<{ id: string; tier: string; provider: string }>;
      total: number;
      asOf: string;
    };
    // The built-in catalog size is derived (never a literal): every endpoint
    // registered in the datasource package is listed here.
    expect(body.total).toBe(builtinEndpoints.length);
    expect(body.interfaces.map((entry) => entry.id)).toContain("cn.calendar.trade_dates");
    expect(body.interfaces.map((entry) => entry.id)).toContain("cn.equity.daily");
    expect(body.interfaces.map((entry) => entry.id)).toContain("cn.equity.daily_tushare");
    expect(body.interfaces.find((entry) => entry.id === "cn.equity.daily")?.tier).toBe("blocked");
    expect(body.asOf).toBeTruthy();
  });

  it("filters by fuzzy q, category and tier", async () => {
    const byQuery = await app.request("/api/v1/datasource/interfaces?q=calendar");
    const queryBody = (await byQuery.json()) as {
      total: number;
      interfaces: Array<{ id: string }>;
    };
    expect(queryBody.total).toBe(1);
    expect(queryBody.interfaces[0]?.id).toBe("cn.calendar.trade_dates");

    const equities = await app.request("/api/v1/datasource/interfaces?category=equity");
    const equityBody = (await equities.json()) as { interfaces: Array<{ id: string }> };
    const expectedEquity = builtinEndpoints
      .filter((definition) => definition.category === "equity")
      .map((definition) => definition.id)
      .sort();
    expect(equityBody.interfaces.map((entry) => entry.id).sort()).toEqual(expectedEquity);

    const blocked = await app.request("/api/v1/datasource/interfaces?tier=blocked");
    const blockedBody = (await blocked.json()) as { interfaces: Array<{ id: string }> };
    const expectedBlocked = ["cn.equity.daily", "cn.equity.universe"];
    // The paid placeholder is blocked only while no TUSHARE_TOKEN is configured;
    // derive that one entry from the registry so the assertion stays honest in
    // both environments instead of hardcoding today's developer machine.
    if (registry.get("cn.equity.daily_tushare")?.tier === "blocked") {
      expectedBlocked.push("cn.equity.daily_tushare");
    }
    expect(blockedBody.interfaces.map((entry) => entry.id).sort()).toEqual(expectedBlocked.sort());
  });

  it("rejects an out-of-range limit with a typed 400", async () => {
    const response = await app.request("/api/v1/datasource/interfaces?limit=999");
    expect(response.status).toBe(400);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("GET /api/v1/datasource/interfaces/{id}", () => {
  it("returns the definition, params schema and recent probes", async () => {
    const response = await app.request("/api/v1/datasource/interfaces/cn.calendar.trade_dates");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      interface: {
        id: string;
        tier: string;
        paramsSchema: Record<string, unknown> | null;
        sampleParams: Record<string, unknown>;
      };
      lastProbe: { latencyMs: number; status: string } | null;
      probes: Array<{ latencyMs: number }>;
    };
    expect(body.interface.id).toBe("cn.calendar.trade_dates");
    expect(body.interface.tier).toBe("certified");
    expect(body.interface.paramsSchema).toMatchObject({ type: "object" });
    expect(body.interface.sampleParams).toEqual({ month: "2025-11" });
    expect(body.lastProbe?.latencyMs).toBe(45);
    expect(body.probes.map((probe) => probe.latencyMs)).toEqual([45, 187]);
  });

  it("describes blocked interfaces instead of hiding them", async () => {
    const response = await app.request("/api/v1/datasource/interfaces/cn.equity.daily");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      interface: { tier: string; notes: string };
      lastProbe: { status: string; errorCode: string } | null;
    };
    expect(body.interface.tier).toBe("blocked");
    expect(body.interface.notes).toContain("WAF");
    expect(body.lastProbe?.errorCode).toBe("network_error");
  });

  it("returns a typed 404 for unknown ids", async () => {
    const response = await app.request("/api/v1/datasource/interfaces/cn.nope.nope");
    expect(response.status).toBe(404);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("ENDPOINT_NOT_FOUND");
  });

  it("rejects an id with path-hostile characters", async () => {
    const response = await app.request("/api/v1/datasource/interfaces/bad%20id!");
    expect(response.status).toBe(400);
  });
});

describe("GET /api/v1/datasource/interfaces/{id}/run", () => {
  it("executes a certified interface and returns the normalised payload", async () => {
    const response = await app.request(
      "/api/v1/datasource/interfaces/cn.calendar.trade_dates/run?month=2025-11",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      id: string;
      tier: string;
      probation: boolean;
      cached: boolean;
      source: string;
      latencyMs: number;
      data: { month: string; days: Array<{ date: string; trading: boolean }> };
    };
    expect(body.id).toBe("cn.calendar.trade_dates");
    expect(body.tier).toBe("certified");
    expect(body.probation).toBe(false);
    expect(body.cached).toBe(false);
    expect(body.source).toBe("upstream");
    expect(body.data.month).toBe("2025-11");
    expect(body.data.days).toHaveLength(4);
    // The wire payload must not leak the upstream URL or transport details.
    expect(JSON.stringify(body)).not.toContain("szse.cn");
  });

  it("serves the second identical call from cache without touching upstream", async () => {
    const url = "/api/v1/datasource/interfaces/cn.calendar.trade_dates/run?month=2025-11";
    const before = transport.calls();
    const first = await app.request(url);
    const firstBody = (await first.json()) as { cached: boolean };
    const second = await app.request(url);
    const secondBody = (await second.json()) as {
      cached: boolean;
      source: string;
      latencyMs: number;
    };
    expect(firstBody.cached).toBe(false);
    expect(secondBody.cached).toBe(true);
    expect(secondBody.source).toBe("cache");
    expect(secondBody.latencyMs).toBe(0);
    expect(transport.calls()).toBe(before + 1);
  });

  it("marks probation results with a notice", async () => {
    const response = await app.request(
      "/api/v1/datasource/interfaces/cn.lhb.sse/run?date=2025-11-20",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      tier: string;
      probation: boolean;
      notice?: string;
      data: { date: string; rows: Array<{ symbol: string }> };
    };
    expect(body.tier).toBe("probation");
    expect(body.probation).toBe(true);
    expect(body.notice).toContain("probation");
    expect(body.data.rows[0]?.symbol).toBe("600881.SH");
  });

  it("refuses blocked interfaces with 403", async () => {
    const response = await app.request(
      "/api/v1/datasource/interfaces/cn.equity.daily/run?symbol=600519",
    );
    expect(response.status).toBe(403);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("ENDPOINT_BLOCKED");
    expect(body.error.message).toContain("blocked");
  });

  it("validates interface params with a 400", async () => {
    const response = await app.request(
      "/api/v1/datasource/interfaces/cn.calendar.trade_dates/run?month=2025-13",
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("INVALID_PARAMS");
    expect(body.error.details).toBeTruthy();
  });

  it("returns 404 for unknown interfaces", async () => {
    const response = await app.request("/api/v1/datasource/interfaces/nope.nope/run");
    expect(response.status).toBe(404);
    expect(((await response.json()) as ErrorBody).error.code).toBe("ENDPOINT_NOT_FOUND");
  });

  it("maps an upstream transport failure to 502", async () => {
    configureDatasource({
      client: createDatasourceClient({
        registry,
        fetchImpl: failingTransport(),
        cache: new DatasourceTtlCache(),
      }),
      probeReportPath: reportPath,
    });
    const response = await app.request(
      "/api/v1/datasource/interfaces/cn.calendar.trade_dates/run?month=2025-11",
    );
    expect(response.status).toBe(502);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("UPSTREAM_UNAVAILABLE");
  });

  it("rate-limits runs with the run window", async () => {
    configureDatasourceRateLimits({
      run: [{ limit: 1, windowMs: 60_000 }],
      catalog: [{ limit: 100, windowMs: 60_000 }],
    });
    const url = "/api/v1/datasource/interfaces/cn.calendar.trade_dates/run?month=2025-11&cache=0";
    const first = await app.request(url);
    expect(first.status).toBe(200);
    const second = await app.request(url);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    const body = (await second.json()) as ErrorBody;
    expect(body.error.code).toBe("RATE_LIMITED");
  });
});

describe("GET /api/v1/datasource/probes", () => {
  it("summarises the committed probe report with registry tiers", async () => {
    const response = await app.request("/api/v1/datasource/probes");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      generatedAt: string | null;
      note: string | null;
      totals: { endpoints: number; samples: number; failed: number };
      interfaces: Array<{
        id: string;
        title: string | null;
        tier: string | null;
        lastStatus: string;
      }>;
    };
    expect(body.generatedAt).toBe("2026-12-03T14:13:03.264Z");
    expect(body.note).toBe("fixture report");
    expect(body.totals).toEqual({ endpoints: 2, samples: 3, ok: 2, degraded: 0, failed: 1 });

    const calendar = body.interfaces.find((row) => row.id === "cn.calendar.trade_dates");
    expect(calendar?.tier).toBe("certified");
    expect(calendar?.title).toContain("交易日历");
    const daily = body.interfaces.find((row) => row.id === "cn.equity.daily");
    expect(daily?.lastStatus).toBe("failed");
    expect(daily?.tier).toBe("blocked");
  });

  it("degrades to an empty summary when no report exists", async () => {
    configureDatasource({ client, probeReportPath: join(reportDir, "missing.json") });
    const response = await app.request("/api/v1/datasource/probes");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      generatedAt: string | null;
      totals: { endpoints: number };
      interfaces: unknown[];
    };
    expect(body.generatedAt).toBeNull();
    expect(body.totals.endpoints).toBe(0);
    expect(body.interfaces).toEqual([]);
  });

  it("uses the environment report when there is no injected report path", async () => {
    configureDatasource({ client, probeReportPath: null });
    vi.stubEnv("DATASOURCE_PROBE_REPORT", reportPath);
    const response = await Promise.resolve(app.request("/api/v1/datasource/probes")).finally(() =>
      vi.unstubAllEnvs(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      generatedAt: string | null;
      totals: { endpoints: number };
      interfaces: Array<{ id: string; tier: string | null }>;
    };
    expect(body.generatedAt).toBeTruthy();
    expect(body.totals.endpoints).toBeGreaterThan(0);
    expect(body.interfaces.some((row) => row.id === "cn.calendar.trade_dates")).toBe(true);
    expect(body.interfaces.find((row) => row.id === "cn.equity.daily")?.tier).toBe("blocked");
  });
});

/**
 * Deterministic probe result for the injected runner: same shape the real
 * `probeAll` produces, without a network call.
 */
function mockProbeResult(
  definition: EndpointDefinition,
  status: ProbeResult["status"] = "ok",
): ProbeResult {
  return {
    id: definition.id,
    status,
    latencyMs: status === "failed" ? 120 : 42,
    httpStatus: status === "failed" ? null : 200,
    schemaOk: status !== "failed",
    rows: status === "failed" ? 0 : 5,
    ...(status === "failed"
      ? {
          error: `Endpoint "${definition.id}" transport failed`,
          errorCode: "network_error" as const,
        }
      : {}),
    checkedAt: "2026-12-03T14:13:03.264Z",
  };
}

interface ProbeRunBody {
  ranAt: string;
  results: Array<{ id: string; status: string }>;
  summary: {
    rows: Array<{ id: string; recommendedTier: string }>;
    totals: { endpoints: number; samples: number; ok: number; degraded: number; failed: number };
  };
  tiers: {
    policy: string;
    applied: Array<{
      id: string;
      from: string;
      to: string;
      source: string;
      reason?: string;
      pinnedAt?: string;
    }>;
    suppressed: Array<{ id: string; from: string; to: string; reason: string }>;
    skipped: Array<{ id: string; reason: string }>;
  };
}

describe("POST /api/v1/datasource/probes/run", () => {
  const ADMIN_TOKEN = "test-datasource-admin-token";
  const pinsPath = join(reportDir, "tier-pins.json");
  const previousAdminToken = process.env.DATASOURCE_ADMIN_TOKEN;
  const previousPinsPath = process.env.DATASOURCE_TIER_PINS;
  const previousPolicy = process.env.DATASOURCE_TIER_POLICY;

  function restoreEnv(name: string, previous: string | undefined): void {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }

  /** POST the admin route; `token: null` omits the header entirely. */
  function postProbeRun(
    options: { token?: string | null; body?: unknown } = {},
  ): Response | Promise<Response> {
    const headers: Record<string, string> = {};
    if (options.token !== null) headers.authorization = `Bearer ${options.token ?? ADMIN_TOKEN}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    return app.request("/api/v1/datasource/probes/run", {
      method: "POST",
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  }

  beforeEach(() => {
    process.env.DATASOURCE_ADMIN_TOKEN = ADMIN_TOKEN;
    // A missing pins file = no pins, so the default sweep is deterministic.
    process.env.DATASOURCE_TIER_PINS = pinsPath;
    delete process.env.DATASOURCE_TIER_POLICY;
    rmSync(pinsPath, { force: true });
  });

  afterEach(() => {
    restoreEnv("DATASOURCE_ADMIN_TOKEN", previousAdminToken);
    restoreEnv("DATASOURCE_TIER_PINS", previousPinsPath);
    restoreEnv("DATASOURCE_TIER_POLICY", previousPolicy);
    rmSync(pinsPath, { force: true });
  });

  it("returns 404 when the admin token is not configured", async () => {
    delete process.env.DATASOURCE_ADMIN_TOKEN;
    const response = await postProbeRun();
    expect(response.status).toBe(404);
    expect(((await response.json()) as ErrorBody).error.code).toBe("NOT_FOUND");
  });

  it("rejects requests without a matching bearer token", async () => {
    const missing = await postProbeRun({ token: null });
    expect(missing.status).toBe(401);
    expect(((await missing.json()) as ErrorBody).error.code).toBe("UNAUTHORIZED");

    const wrong = await postProbeRun({ token: "not-the-admin-token" });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as ErrorBody).error.code).toBe("UNAUTHORIZED");
  });

  it("sweeps routine interfaces only and returns the in-process tier decisions", async () => {
    const catalogSize = builtinEndpoints.filter((e) => !isSupplemental(e.id)).length;
    const seen = { ids: [] as string[], samples: [] as number[] };
    const runner: DatasourceProbeRunner = async (definitions, options) => {
      seen.ids = definitions.map((definition) => definition.id);
      seen.samples.push(options.samples);
      return definitions.map((definition) => mockProbeResult(definition, "ok"));
    };
    configureDatasource({ client, probeReportPath: reportPath, probeRunner: runner });

    // No body at all: the cron path. `samples` defaults to 1.
    const response = await postProbeRun();
    expect(response.status).toBe(200);
    const body = (await response.json()) as ProbeRunBody;

    expect(body.ranAt).toBeTruthy();
    expect(new Date(body.ranAt).toString()).not.toBe("Invalid Date");
    expect(body.results).toHaveLength(catalogSize);
    expect(body.summary.rows).toHaveLength(catalogSize);
    expect(body.summary.totals).toEqual({
      endpoints: catalogSize,
      samples: catalogSize,
      ok: catalogSize,
      degraded: 0,
      failed: 0,
    });
    expect(seen.ids).toHaveLength(catalogSize);
    expect(seen.samples).toEqual([1]);

    expect(body.tiers.policy).toBe("downgrade-only");
    // All-ok recommendations are promotions or no-ops; downgrade-only refuses both.
    expect(body.tiers.applied).toEqual([]);
    expect(body.tiers.suppressed).toHaveLength(catalogSize);
    expect(body.tiers.skipped).toEqual([]);

    // The response must not leak upstream URLs or the admin token.
    expect(JSON.stringify(body)).not.toMatch(/https?:\/\//);
    expect(JSON.stringify(body)).not.toContain(ADMIN_TOKEN);
  });

  it("forwards an explicit samples value and rejects out-of-range values", async () => {
    const seen: number[] = [];
    const runner: DatasourceProbeRunner = async (definitions, options) => {
      seen.push(options.samples);
      return definitions.map((definition) => mockProbeResult(definition));
    };
    configureDatasource({ client, probeReportPath: reportPath, probeRunner: runner });

    const ok = await postProbeRun({ body: { samples: 2 } });
    expect(ok.status).toBe(200);
    expect(seen).toEqual([2]);

    const invalid = await postProbeRun({ body: { samples: 4 } });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as ErrorBody).error.code).toBe("VALIDATION_ERROR");
  });

  it("applies pins first and then policy-gated report downgrades", async () => {
    const pinnedId = "cn.calendar.trade_dates";
    const downgradedId = "cn.lhb.sse";
    writeFileSync(
      pinsPath,
      JSON.stringify({
        pins: [{ id: pinnedId, tier: "probation", reason: "test: conservative pin" }],
      }),
      "utf8",
    );
    const runner: DatasourceProbeRunner = async (definitions) =>
      definitions.map((definition) =>
        definition.id === pinnedId || definition.id === downgradedId
          ? mockProbeResult(definition, "failed")
          : mockProbeResult(definition, "ok"),
      );
    configureDatasource({ client, probeReportPath: reportPath, probeRunner: runner });

    const response = await postProbeRun();
    expect(response.status).toBe(200);
    const body = (await response.json()) as ProbeRunBody;

    // Pin wins: certified → probation, and the id is protected from the report.
    expect(body.tiers.applied).toContainEqual(
      expect.objectContaining({ id: pinnedId, from: "certified", to: "probation", source: "pin" }),
    );
    expect(body.tiers.skipped).toContainEqual({ id: pinnedId, reason: "pinned" });
    expect(client.registry.get(pinnedId)?.tier).toBe("probation");

    // A real failure is a strict downgrade, so downgrade-only applies it.
    expect(body.tiers.applied).toContainEqual(
      expect.objectContaining({
        id: downgradedId,
        from: "probation",
        to: "blocked",
        source: "overrides",
      }),
    );
    expect(client.registry.get(downgradedId)?.tier).toBe("blocked");
  });

  it("returns 409 while a sweep is already in flight", async () => {
    let release: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: DatasourceProbeRunner = async (definitions) => {
      markStarted?.();
      await gate;
      return definitions.map((definition) => mockProbeResult(definition));
    };
    configureDatasource({ client, probeReportPath: reportPath, probeRunner: runner });

    const firstPromise = postProbeRun();
    await started;
    const second = await postProbeRun();
    expect(second.status).toBe(409);
    expect(((await second.json()) as ErrorBody).error.code).toBe("PROBE_IN_PROGRESS");

    release?.();
    const first = await firstPromise;
    expect(first.status).toBe(200);
  });

  it("rate-limits probe triggers with the probe window", async () => {
    const runner: DatasourceProbeRunner = async (definitions) =>
      definitions.map((definition) => mockProbeResult(definition));
    configureDatasource({ client, probeReportPath: reportPath, probeRunner: runner });
    configureDatasourceRateLimits({
      run: DATASOURCE_RATE_LIMITS.run,
      catalog: DATASOURCE_RATE_LIMITS.catalog,
      probe: [{ limit: 1, windowMs: 60_000 }],
    });

    const first = await postProbeRun();
    expect(first.status).toBe(200);
    const second = await postProbeRun();
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    expect(((await second.json()) as ErrorBody).error.code).toBe("RATE_LIMITED");
  });
});

describe("OpenAPI document", () => {
  it("publishes the datasource routes", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/datasource/interfaces");
    expect(document.paths).toHaveProperty("/api/v1/datasource/interfaces/{id}");
    expect(document.paths).toHaveProperty("/api/v1/datasource/interfaces/{id}/run");
    expect(document.paths).toHaveProperty("/api/v1/datasource/probes");
    expect(document.paths).toHaveProperty("/api/v1/datasource/probes/run");

    // The admin trigger must document its optional body and every error code.
    const probeRun = document.paths?.["/api/v1/datasource/probes/run"] as unknown as
      | { post?: { requestBody?: unknown; responses?: Record<string, unknown> } }
      | undefined;
    expect(probeRun?.post?.requestBody).toBeDefined();
    expect(Object.keys(probeRun?.post?.responses ?? {})).toEqual([
      "200",
      "400",
      "401",
      "404",
      "409",
      "429",
    ]);
  });

  it("keeps the production rate-limit policy tighter for runs than catalog reads", () => {
    expect(DATASOURCE_RATE_LIMITS.run[0]?.limit).toBeLessThan(
      DATASOURCE_RATE_LIMITS.catalog[0]?.limit ?? Number.POSITIVE_INFINITY,
    );
    // A sweep is minutes of upstream traffic, so production allows just two.
    expect(DATASOURCE_RATE_LIMITS.probe?.[0]?.limit).toBe(2);
    expect(DATASOURCE_RATE_LIMITS.probe?.[0]?.windowMs).toBe(60_000);
  });
});
