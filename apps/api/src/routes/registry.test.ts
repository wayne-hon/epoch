import type { Auth } from "@epoch/auth";
import { createSyntheticProvider } from "@epoch/core";
import { createDatabase, type DatabaseHandle, insertCandles, upsertInstrument } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";

/**
 * HTTP tests for the cross-cutting capabilities: the reproducibility registry,
 * the audit log, the strategy lifecycle and the validation wiring that ties
 * them together.
 *
 * The app is built over a real (in-memory, migrated) SQLite database and a
 * synthetic candle provider, exactly like `app.test.ts`: these tests prove the
 * HTTP contract and the wiring, not mocks of them.
 */

const asOf = new Date(Date.UTC(2026, 11, 1));
const logger = pino({ level: "silent" });
const SYMBOL = "600519.SH";

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;

const JSON_HEADERS = { "content-type": "application/json" };
const post = (body: unknown) => ({
  method: "POST" as const,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

/** Auth stub with no session: proves the guarded reads/writes reject anonymous callers. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const provider = createSyntheticProvider({ asOf });

  const instrument = await upsertInstrument(handle.db, {
    symbol: SYMBOL,
    name: "贵州茅台",
    market: "cn",
    exchange: "SSE",
    currency: "CNY",
    assetClass: "equity",
    lotSize: 100,
    priceLimitPct: 0.1,
  });
  const candles = await provider.getCandles({ symbol: SYMBOL, interval: "1d" });
  await insertCandles(
    handle.db,
    candles.map((candle) => ({
      instrumentId: instrument.id,
      interval: "1d" as const,
      ts: new Date(candle.time),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
    })),
  );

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

/** Creates an approved hypothesis + experiment and returns their ids. */
async function createExperimentFixture(): Promise<{ hypothesisId: string; experimentId: string }> {
  const hypothesisResponse = await app.request(
    "/api/v1/research/hypotheses",
    post({
      title: "Registry wiring hypothesis",
      economicClaim: "A 20/60 SMA crossover captures medium-term trend persistence.",
      dependentVariable: "forward 5-day return",
      predictors: ["sma20", "sma60"],
      sampleFrom: "2022-01-04",
      sampleTo: "2026-12-01",
      nullHypothesis: "The crossover has no edge after costs.",
      economicStory: "Slow institutional flows make trends persist.",
    }),
  );
  expect(hypothesisResponse.status).toBe(201);
  const { hypothesis } = (await hypothesisResponse.json()) as { hypothesis: { id: string } };

  const experimentResponse = await app.request(
    "/api/v1/research/experiments",
    post({
      hypothesisId: hypothesis.id,
      strategySpec: {
        kind: "sma_cross",
        symbol: SYMBOL,
        interval: "1d",
        fast: 20,
        slow: 60,
        market: "cn",
        lotSize: 100,
        priceLimitPct: 0.1,
      },
      splitConfig: { folds: 4, embargo: 3, horizon: 1 },
      costModel: { feeBps: 5, slippageBps: 2 },
    }),
  );
  expect(experimentResponse.status).toBe(201);
  const { experiment } = (await experimentResponse.json()) as { experiment: { id: string } };
  return { hypothesisId: hypothesis.id, experimentId: experiment.id };
}

describe("POST /api/v1/research/registry", () => {
  it("registers a run and deduplicates the same content address", async () => {
    const body = {
      runId: "manual-run-1",
      codeVersion: "0.1.0-test",
      dataAsOf: "2026-12-01",
      universeSnapshot: { symbols: [SYMBOL], market: "cn" },
      seed: 0,
      config: {
        symbol: SYMBOL,
        fastPeriods: [10, 20],
        slowPeriods: [30, 60],
        folds: 4,
        capital: 1_000_000,
        calibrate: true,
      },
    };

    const first = await app.request("/api/v1/research/registry", post(body));
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      created: boolean;
      entry: {
        id: string;
        configHash: string;
        dataAsOf: string;
        runId: string;
        createdAt: string;
        config: Record<string, unknown>;
      };
    };
    expect(firstBody.created).toBe(true);
    expect(firstBody.entry.runId).toBe("manual-run-1");
    expect(firstBody.entry.dataAsOf).toBe("2026-12-01");
    expect(firstBody.entry.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(firstBody.entry.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // P7: `config.dataQuality` is optional — entries registered without it (the
    // pre-P7 shape, and this external-runner body) stay readable unchanged.
    expect(firstBody.entry.config).toEqual(body.config);
    expect(firstBody.entry.config).not.toHaveProperty("dataQuality");

    // Same triple, different run id: the original row wins, no second "discovery".
    const again = await app.request(
      "/api/v1/research/registry",
      post({ ...body, runId: "manual-run-1-retry" }),
    );
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as {
      created: boolean;
      entry: { id: string; configHash: string };
    };
    expect(againBody.created).toBe(false);
    expect(againBody.entry.id).toBe(firstBody.entry.id);
    expect(againBody.entry.configHash).toBe(firstBody.entry.configHash);

    const listed = await app.request("/api/v1/research/registry?limit=10");
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { entries: Array<{ id: string }> };
    expect(listedBody.entries.map((entry) => entry.id)).toContain(firstBody.entry.id);

    // Both registration attempts were audited, including the deduplicated one.
    const audit = await app.request(
      `/api/v1/audit?entity=experiment_registry&entityId=${firstBody.entry.id}`,
    );
    expect(audit.status).toBe(200);
    const auditBody = (await audit.json()) as {
      entries: Array<{ action: string; payload: { created: boolean } }>;
    };
    expect(auditBody.entries).toHaveLength(2);
    expect(auditBody.entries.every((entry) => entry.action === "registry.register")).toBe(true);
    expect(auditBody.entries.map((entry) => entry.payload.created).sort()).toEqual([false, true]);
  });

  it("rejects a malformed registration with a typed validation error", async () => {
    const response = await app.request(
      "/api/v1/research/registry",
      post({ runId: "bad", codeVersion: "x", dataAsOf: "01/12/2026", config: {} }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("strategy lifecycle endpoints", () => {
  it("creates, transitions and rejects illegal moves", async () => {
    const created = await app.request(
      "/api/v1/research/strategies/sma-cross-api/transition",
      post({ to: "draft", reason: "first implementation" }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      created: boolean;
      strategy: { state: string; version: number; reason: string | null };
    };
    expect(createdBody.created).toBe(true);
    expect(createdBody.strategy.state).toBe("draft");
    expect(createdBody.strategy.version).toBe(1);

    const probation = await app.request(
      "/api/v1/research/strategies/sma-cross-api/transition",
      post({ to: "probation" }),
    );
    expect(probation.status).toBe(200);
    const probationBody = (await probation.json()) as {
      created: boolean;
      strategy: { state: string; version: number };
    };
    expect(probationBody.created).toBe(false);
    expect(probationBody.strategy.state).toBe("probation");
    expect(probationBody.strategy.version).toBe(2);

    // probation -> weighted skips the active rung: illegal, and writes nothing.
    const illegal = await app.request(
      "/api/v1/research/strategies/sma-cross-api/transition",
      post({ to: "weighted" }),
    );
    expect(illegal.status).toBe(422);
    const illegalBody = (await illegal.json()) as {
      error: { code: string; details: { from: string; to: string; allowed: string[] } };
    };
    expect(illegalBody.error.code).toBe("UNPROCESSABLE_ENTITY");
    expect(illegalBody.error.details.from).toBe("probation");
    expect(illegalBody.error.details.to).toBe("weighted");
    expect(illegalBody.error.details.allowed).toEqual(["active", "retired"]);

    const current = await app.request("/api/v1/research/strategies/sma-cross-api");
    expect(current.status).toBe(200);
    const currentBody = (await current.json()) as { strategy: { state: string; version: number } };
    expect(currentBody.strategy.state).toBe("probation");
    expect(currentBody.strategy.version).toBe(2);

    const missing = await app.request("/api/v1/research/strategies/ghost-strategy");
    expect(missing.status).toBe(404);
    const missingTransition = await app.request(
      "/api/v1/research/strategies/ghost-strategy/transition",
      post({ to: "active" }),
    );
    expect(missingTransition.status).toBe(404);
  });

  it("records post-mortems once per cause and lists the graveyard", async () => {
    const burial = await app.request(
      "/api/v1/research/strategies/sma-cross-api/bury",
      post({ reasonCode: "cost", evidence: "Stamp-duty change erased the edge" }),
    );
    expect(burial.status).toBe(201);
    const burialBody = (await burial.json()) as {
      created: boolean;
      burial: { strategyId: string; reasonCode: string; evidence: string };
    };
    expect(burialBody.created).toBe(true);
    expect(burialBody.burial.reasonCode).toBe("cost");

    const duplicate = await app.request(
      "/api/v1/research/strategies/sma-cross-api/bury",
      post({ reasonCode: "cost", evidence: "same finding, restated" }),
    );
    expect(duplicate.status).toBe(200);
    const duplicateBody = (await duplicate.json()) as { created: boolean };
    expect(duplicateBody.created).toBe(false);

    const unknown = await app.request(
      "/api/v1/research/strategies/never-tracked/bury",
      post({ reasonCode: "luck", evidence: "one good quarter" }),
    );
    expect(unknown.status).toBe(404);

    const graveyard = await app.request("/api/v1/research/strategies/graveyard?limit=10");
    expect(graveyard.status).toBe(200);
    const graveyardBody = (await graveyard.json()) as {
      burials: Array<{ strategyId: string; reasonCode: string }>;
    };
    expect(graveyardBody.burials).toContainEqual(
      expect.objectContaining({ strategyId: "sma-cross-api", reasonCode: "cost" }),
    );

    // Burying is audited as its own action.
    const audit = await app.request(
      "/api/v1/audit?entity=strategy&entityId=sma-cross-api&action=strategy.bury",
    );
    const auditBody = (await audit.json()) as { entries: Array<{ action: string }> };
    expect(auditBody.entries).toHaveLength(2);
  });

  it("rejects burying a strategy without a tracked lifecycle", async () => {
    const response = await app.request(
      "/api/v1/research/strategies/never-tracked/transition",
      post({ to: "retired" }),
    );
    expect(response.status).toBe(404);
  });
});

describe("validation wiring", () => {
  it("registers the run and audits experiment.validate", async () => {
    const { hypothesisId, experimentId } = await createExperimentFixture();

    const validated = await app.request(
      `/api/v1/research/experiments/${experimentId}/validate`,
      post({}),
    );
    expect(validated.status).toBe(200);
    const validation = (await validated.json()) as {
      trial: { id: string; seq: number };
      trialCount: number;
      report: { window: { to: string } };
    };
    expect(validation.trial.seq).toBe(1);
    expect(validation.trialCount).toBe(1);
    const dataAsOf = validation.report.window.to;

    // P5: the HTTP surface is a human decision. The trial it persists must say
    // so, so an agent-produced trial cannot be mistaken for one.
    const detail = await app.request(`/api/v1/research/experiments/${experimentId}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      trials: Array<{ id: string; params: Record<string, unknown> }>;
    };
    expect(detailBody.trials).toHaveLength(1);
    expect(detailBody.trials[0]?.id).toBe(validation.trial.id);
    expect(detailBody.trials[0]?.params.source).toBe("human");

    const registry = await app.request(`/api/v1/research/registry?experimentId=${experimentId}`);
    expect(registry.status).toBe(200);
    const registryBody = (await registry.json()) as {
      entries: Array<{
        runId: string;
        hypothesisId: string;
        experimentId: string;
        configHash: string;
        dataAsOf: string;
        codeVersion: string;
        seed: number;
        config: Record<string, unknown>;
        universeSnapshot: Record<string, unknown>;
      }>;
    };
    expect(registryBody.entries).toHaveLength(1);
    const [entry] = registryBody.entries;
    expect(entry).toBeDefined();
    if (!entry) throw new Error("registry entry missing");
    expect(entry.runId).toBe(`trial:${validation.trial.id}`);
    expect(entry.hypothesisId).toBe(hypothesisId);
    expect(entry.experimentId).toBe(experimentId);
    expect(entry.codeVersion).toBe("test");
    expect(entry.dataAsOf).toBe(dataAsOf);
    expect(entry.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.seed).toBe(0);
    expect(entry.config).toEqual({
      engine: "walk_forward",
      executionVersion: 2,
      symbol: SYMBOL,
      // The validate route's body schema materialises its declared defaults, so
      // these are exactly the grids the engine consumed for `{}` overrides.
      fastPeriods: [5, 10, 20, 30],
      slowPeriods: [20, 30, 50, 60],
      folds: 6,
      capital: 1_000_000,
      calibrate: true,
      dataAsOf,
      // P7: the report's data-quality declaration is frozen into the content
      // address, so a PIT and a non-PIT run of the same grid cannot deduplicate.
      dataQuality: {
        source: "synthetic",
        pointInTime: true,
        delayMinutes: 0,
        asOf: null,
      },
    });
    expect(entry.universeSnapshot).toEqual(
      expect.objectContaining({ symbols: [SYMBOL], market: "cn", interval: "1d", lotSize: 100 }),
    );

    const audit = await app.request(
      `/api/v1/audit?entity=experiment&entityId=${experimentId}&action=experiment.validate`,
    );
    expect(audit.status).toBe(200);
    const auditBody = (await audit.json()) as {
      entries: Array<{ payload: { trialId: string; runId: string; configHash: string } }>;
    };
    expect(auditBody.entries).toHaveLength(1);
    expect(auditBody.entries[0]?.payload.trialId).toBe(validation.trial.id);
    expect(auditBody.entries[0]?.payload.runId).toBe(entry.runId);
    expect(auditBody.entries[0]?.payload.configHash).toBe(entry.configHash);

    // Re-running the identical configuration consumes another trial but keeps
    // one registry row (same content address) and appends a second audit entry.
    const repeated = await app.request(
      `/api/v1/research/experiments/${experimentId}/validate`,
      post({}),
    );
    expect(repeated.status).toBe(200);
    const repeatedBody = (await repeated.json()) as { trialCount: number };
    expect(repeatedBody.trialCount).toBe(2);

    const registryAgain = await app.request(
      `/api/v1/research/registry?experimentId=${experimentId}`,
    );
    const registryAgainBody = (await registryAgain.json()) as { entries: unknown[] };
    expect(registryAgainBody.entries).toHaveLength(1);

    const auditAgain = await app.request(
      `/api/v1/audit?entity=experiment&entityId=${experimentId}&action=experiment.validate`,
    );
    const auditAgainBody = (await auditAgain.json()) as { entries: unknown[] };
    expect(auditAgainBody.entries).toHaveLength(2);
  }, 60_000);
});

describe("audit read surface", () => {
  it("filters and pages audit entries", async () => {
    const filtered = await app.request("/api/v1/audit?action=registry.register&limit=1");
    expect(filtered.status).toBe(200);
    const body = (await filtered.json()) as {
      entries: Array<{ action: string; entity: string }>;
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.action).toBe("registry.register");
    expect(body.entries[0]?.entity).toBe("experiment_registry");

    const invalid = await app.request("/api/v1/audit?limit=9999");
    expect(invalid.status).toBe(400);
  });

  it("exposes the new paths in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    for (const path of [
      "/api/v1/research/registry",
      "/api/v1/audit",
      "/api/v1/research/strategies/graveyard",
      "/api/v1/research/strategies/{id}",
      "/api/v1/research/strategies/{id}/transition",
      "/api/v1/research/strategies/{id}/bury",
    ]) {
      expect(document.paths).toHaveProperty(path);
    }
  });
});

describe("auth gates", () => {
  it("requires a session for writes and for audit reads when auth is configured", async () => {
    const write = await authApp.request(
      "/api/v1/research/registry",
      post({
        runId: "unauthorised-run",
        codeVersion: "test",
        dataAsOf: "2026-12-01",
        config: {},
      }),
    );
    expect(write.status).toBe(401);
    const writeBody = (await write.json()) as { error: { code: string } };
    expect(writeBody.error.code).toBe("UNAUTHORIZED");

    const audit = await authApp.request("/api/v1/audit");
    expect(audit.status).toBe(401);

    // Reads stay public for the demo surface: registry entries and lifecycle
    // states are evidence, not secrets.
    const reads = await authApp.request("/api/v1/research/registry?limit=5");
    expect(reads.status).toBe(200);
    const strategy = await authApp.request("/api/v1/research/strategies/sma-cross-api");
    expect(strategy.status).toBe(200);
    const graveyard = await authApp.request("/api/v1/research/strategies/graveyard");
    expect(graveyard.status).toBe(200);
  });
});
