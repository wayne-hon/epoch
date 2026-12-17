import type { AgentTool, ToolContext } from "@epoch/agent";
import { createSyntheticProvider } from "@epoch/core";
import {
  countTrials,
  createDatabase,
  type DatabaseHandle,
  insertCandles,
  listAudit,
  listRegistry,
  upsertInstrument,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEpochTools } from "../../agent/tools";
import { createApp } from "../../app";
import { getEnv } from "../../env";
import { TtlCache } from "../../lib/cache";

/**
 * The unified validation-evidence registration point (`services/registry.ts`).
 *
 * Before this round only the HTTP validate route registered a run in
 * `experiment_registry`; the agent tool wrote a trial plus an audit row, so an
 * agent-produced degree of freedom had no content address. These tests pin the
 * fix from both surfaces:
 *
 * 1. HTTP validate and agent `run_validation` produce the *same* content address
 *    for identical inputs (one registry implementation, one hash composition);
 * 2. repeated validation — same surface or across surfaces — consumes trials but
 *    never inserts a second registry row;
 * 3. a stateless agent run (no `experimentId`) registers nothing, yet its audit
 *    entry still carries `codeVersion` + `dataQuality`.
 *
 * The app and tool run over one in-memory migrated SQLite database and the
 * synthetic candle provider, exactly like `routes/registry.test.ts`, so the
 * assertions are about wiring rather than mocks.
 */

const asOf = new Date(Date.UTC(2026, 11, 1));
const logger = pino({ level: "silent" });
const SYMBOL = "600519.SH";

/**
 * The exact grid the HTTP validate route materialises for a `{}` body (its
 * schema defaults). The agent tool takes its grid from the model instead, so
 * these tests pass the same numbers explicitly to line the two surfaces up.
 */
const HTTP_DEFAULT_GRID = {
  fastPeriods: [5, 10, 20, 30],
  slowPeriods: [20, 30, 50, 60],
  folds: 6,
  capital: 1_000_000,
  calibrate: true,
} as const;

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;

const JSON_HEADERS = { "content-type": "application/json" };
const post = (body: unknown) => ({
  method: "POST" as const,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

function context(sessionId: string): ToolContext {
  return { sessionId, toolCallId: "call-registry", onUpdate: () => {} };
}

function tool(name: string): AgentTool {
  const tools = createEpochTools({ db: handle.db, cache: new TtlCache() });
  const found = tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`tool ${name} is not registered`);
  return found as AgentTool;
}

/** Creates an approved hypothesis + experiment over HTTP and returns their ids. */
async function createExperimentFixture(): Promise<{
  hypothesisId: string;
  experimentId: string;
}> {
  const hypothesisResponse = await app.request(
    "/api/v1/research/hypotheses",
    post({
      title: "Unified registry hypothesis",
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
}, 120_000);

afterAll(async () => {
  await handle.close();
});

interface AgentValidationPayload {
  source: string;
  experimentId: string | null;
  trial: { id: string; seq: number; source: string } | null;
  registry: { id: string; created: boolean } | null;
  window: { to: string };
  dataQuality: unknown;
}

describe("unified validation evidence registration", () => {
  it("registers the same content address from the agent tool and the HTTP route", async () => {
    const { hypothesisId, experimentId } = await createExperimentFixture();

    // Agent validation: the trial lands first, then the registry entry.
    const sessionId = "sess-registry-parity";
    const result = await tool("run_validation").execute(
      { ...HTTP_DEFAULT_GRID, symbol: SYMBOL, experimentId },
      context(sessionId),
    );
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content) as AgentValidationPayload;
    expect(payload.experimentId).toBe(experimentId);
    expect(payload.trial).not.toBeNull();
    expect(payload.registry).not.toBeNull();
    expect(payload.registry?.created).toBe(true);
    const registryId = payload.registry?.id;
    if (!registryId || !payload.trial) throw new Error("expected a registered agent trial");

    const entries = await listRegistry(handle.db, { experimentId });
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    if (!entry) throw new Error("registry entry missing");

    // The agent path registers the same shape the HTTP route does: config
    // contains the consumed grid, the data cut-off and the frozen data quality,
    // codeVersion is the resolved boot version, seed is 0.
    expect(entry.id).toBe(registryId);
    expect(entry.runId).toBe(`trial:${payload.trial.id}`);
    expect(entry.hypothesisId).toBe(hypothesisId);
    expect(entry.experimentId).toBe(experimentId);
    expect(entry.codeVersion).toBe(getEnv().codeVersion);
    expect(entry.dataAsOf).toBe(payload.window.to);
    expect(entry.seed).toBe(0);
    expect(entry.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.config).toEqual({
      engine: "walk_forward",
      executionVersion: 2,
      symbol: SYMBOL,
      fastPeriods: HTTP_DEFAULT_GRID.fastPeriods,
      slowPeriods: HTTP_DEFAULT_GRID.slowPeriods,
      folds: HTTP_DEFAULT_GRID.folds,
      capital: HTTP_DEFAULT_GRID.capital,
      calibrate: HTTP_DEFAULT_GRID.calibrate,
      dataAsOf: payload.window.to,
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

    // The agent audit names the registry entry it created.
    const audits = await listAudit(handle.db, {
      action: "agent.validation",
      actorId: `agent:${sessionId}`,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.payload).toMatchObject({
      source: "agent",
      codeVersion: getEnv().codeVersion,
      experimentId,
      trialId: payload.trial.id,
      registryId,
      registryCreated: true,
    });

    // HTTP validate for the identical grid reaches the *same* content address:
    // the shared implementation deduplicates instead of minting a second run.
    const httpValidated = await app.request(
      `/api/v1/research/experiments/${experimentId}/validate`,
      post({}),
    );
    expect(httpValidated.status).toBe(200);

    const afterHttp = await listRegistry(handle.db, { experimentId });
    expect(afterHttp).toHaveLength(1);
    expect(afterHttp[0]?.id).toBe(entry.id);
    expect(afterHttp[0]?.configHash).toBe(entry.configHash);
    expect(await countTrials(handle.db, experimentId)).toBe(2);

    // ... while the HTTP attempt is still audited as its own attempt.
    const httpAudits = await listAudit(handle.db, {
      action: "experiment.validate",
      entityId: experimentId,
    });
    expect(httpAudits).toHaveLength(1);
    expect(httpAudits[0]?.payload).toMatchObject({
      runId: entry.runId,
      configHash: entry.configHash,
    });
  }, 90_000);

  it("keeps one registry row when the agent validates the same experiment twice", async () => {
    const { experimentId } = await createExperimentFixture();
    const sessionId = "sess-registry-idempotent";
    // A fold grid no other test registers, so the first run is a real insert
    // rather than a dedupe of the previous test's content address (the registry
    // triple is global, not scoped to an experiment).
    const input = { ...HTTP_DEFAULT_GRID, folds: 5, symbol: SYMBOL, experimentId };

    const first = JSON.parse(
      (await tool("run_validation").execute(input, context(sessionId))).content,
    ) as AgentValidationPayload;
    expect(first.registry?.created).toBe(true);
    const [entry] = await listRegistry(handle.db, { experimentId });
    if (!entry) throw new Error("registry entry missing");

    const second = JSON.parse(
      (await tool("run_validation").execute(input, context(sessionId))).content,
    ) as AgentValidationPayload;
    expect(second.registry?.id).toBe(first.registry?.id);
    expect(second.registry?.created).toBe(false);
    expect(second.trial?.seq).toBe(2);

    // Two trials, one content address, two audit attempts.
    expect(await countTrials(handle.db, experimentId)).toBe(2);
    expect(await listRegistry(handle.db, { experimentId })).toHaveLength(1);
    const audits = await listAudit(handle.db, {
      action: "agent.validation",
      actorId: `agent:${sessionId}`,
    });
    expect(audits).toHaveLength(2);
    expect(audits.map((audit) => (audit.payload as { registryId: string }).registryId)).toEqual([
      entry.id,
      entry.id,
    ]);
  }, 90_000);

  it("registers nothing for a stateless agent run but still audits version + data quality", async () => {
    const { hypothesisId } = await createExperimentFixture();
    const sessionId = "sess-registry-stateless";

    const result = await tool("run_validation").execute(
      { ...HTTP_DEFAULT_GRID, symbol: SYMBOL },
      context(sessionId),
    );
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content) as AgentValidationPayload;
    expect(payload.experimentId).toBeNull();
    expect(payload.trial).toBeNull();
    expect(payload.registry).toBeNull();

    // Nothing content-addressed: the run belongs to no experiment.
    expect(await listRegistry(handle.db, { hypothesisId })).toHaveLength(0);

    const audits = await listAudit(handle.db, {
      action: "agent.validation",
      actorId: `agent:${sessionId}`,
    });
    expect(audits).toHaveLength(1);
    const auditPayload = audits[0]?.payload as {
      source: string;
      codeVersion: string;
      dataQuality: unknown;
      trialId: string | null;
      registryId: string | null;
    };
    expect(auditPayload.source).toBe("agent");
    expect(auditPayload.codeVersion).toBe(getEnv().codeVersion);
    expect(auditPayload.dataQuality).toEqual(payload.dataQuality);
    expect(auditPayload.trialId).toBeNull();
    expect(auditPayload.registryId).toBeNull();
  }, 90_000);
});
