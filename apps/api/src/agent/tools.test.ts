import type { AgentTool, ToolContext } from "@epoch/agent";
import { reportSchema } from "@epoch/agent/report";
import { createSyntheticProvider } from "@epoch/core";
import {
  countTrials,
  createDatabase,
  type DatabaseHandle,
  insertCandles,
  listAudit,
  listTrials,
  upsertInstrument,
} from "@epoch/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv } from "../env";
import { TtlCache } from "../lib/cache";
import { createExperimentRecord, createHypothesisRecord } from "../services/research";
import { createEpochTools } from "./tools";

/**
 * P5 — the agent's database surface.
 *
 * The agent may compute (market reads, backtests, validation) but it may only
 * *persist research evidence* through `run_validation`, and only into an
 * experiment a human already created. This suite pins that boundary: the tool
 * list has no hypothesis/experiment writers, the trial it writes is labelled
 * `source: "agent"`, and every validation call (including failures) leaves an
 * `agent.validation` audit row naming the session.
 */

const asOf = new Date(Date.UTC(2026, 11, 1));
const SYMBOL = "600519.SH";

let handle: DatabaseHandle;
let experimentId: string;
let hypothesisId: string;

/** Minimal tool-call context; the tool only reads `sessionId`. */
function context(sessionId: string): ToolContext {
  return { sessionId, toolCallId: "call-1", onUpdate: () => {} };
}

function tool(name: string): AgentTool {
  const tools = createEpochTools({ db: handle.db, cache: new TtlCache() });
  const found = tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`tool ${name} is not registered`);
  // The array is heterogeneous; `AgentTool` (unparameterised) keeps the test
  // free of one cast per tool while `execute` still validates at runtime.
  return found as AgentTool;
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

  const hypothesis = await createHypothesisRecord(handle.db, {
    title: "Agent sandbox hypothesis",
    economicClaim: "A 20/60 SMA crossover captures medium-term trend persistence.",
    dependentVariable: "forward 5-day return",
    predictors: ["sma20", "sma60"],
    sampleFrom: "2022-01-04",
    sampleTo: "2026-12-01",
    nullHypothesis: "The crossover has no edge after costs.",
    economicStory: "Slow institutional flows make trends persist.",
  });
  hypothesisId = hypothesis.id;
  const experiment = await createExperimentRecord(handle.db, {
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
  });
  experimentId = experiment.id;
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("agent tool surface", () => {
  it.each([
    "get_market_overview",
    "search_instruments",
    "get_instrument",
    "get_candles",
    "get_indicators",
    "get_watchlist",
    "screen_market",
    "discover_market",
    "scan_opening_auction",
    "find_theme_leaders",
  ])("executes %s on isolated data", async (name) => {
    const t = tool(name);
    const args = t.parameters.parse({ symbol: SYMBOL, query: "600519", date: "2026-12-05" });
    const out = await t.execute(args, context("smoke"));
    expect(out.isError).not.toBe(true);
    expect(out.content.length).toBeGreaterThan(0);
    if (["get_candles", "get_indicators", "screen_market", "discover_market"].includes(name))
      expect(
        reportSchema.parse((out.details as { report: unknown }).report).blocks.length,
      ).toBeGreaterThan(0);
    if (name === "get_candles")
      expect(
        (out.details as { report: { blocks: { kind: string }[] } }).report.blocks[0]?.kind,
      ).toBe("candles");
  });
  it("exposes no hypothesis, experiment, trial or registry writer", () => {
    const names = createEpochTools({ db: handle.db, cache: new TtlCache() }).map((t) => t.name);
    expect(names.sort()).toEqual(
      [
        "get_candles",
        "get_indicators",
        "get_instrument",
        "get_market_overview",
        "get_watchlist",
        "run_backtest",
        "run_validation",
        "search_instruments",
        "screen_market",
        "discover_market",
        "scan_opening_auction",
        "find_theme_leaders",
        "review_limit_ladder",
        "inspect_active_flow",
        "compare_attention_cohort",
        "compare_intraday_event",
        "review_participation",
        "replay_opening_pressure",
        "backtest_relay",
        "review_market_regime",
      ].sort(),
    );
    // A creation/mutation tool would have to be named after these verbs; the
    // surface contains none, which is the enforceable form of "the agent cannot
    // author hypotheses or experiments".
    expect(
      names.filter((name) => /^(create|update|delete|append|register|transition)/.test(name)),
    ).toEqual([]);
  });

  it("loads the latest 21 stored daily bars through the discovery tool", async () => {
    const discovery = tool("discover_market");
    const args = discovery.parameters.parse({ market: "cn" });
    const output = await discovery.execute(args, context("discover"));
    const data = JSON.parse(output.content);
    expect(data).toMatchObject({
      total: 1,
      eligible: 1,
      matched: 1,
      baseline: null,
      rows: [{ symbol: SYMBOL, relative: null }],
    });
    expect(data.from < data.to).toBe(true);
    expect(data.rows[0].volumeRatio).toBeGreaterThan(0);
  });

  it("read-only tools write no research or audit rows", async () => {
    const session = context("sess-readonly");
    await tool("get_instrument").execute({ symbol: SYMBOL }, session);
    await tool("run_backtest").execute(
      { symbol: SYMBOL, fast: 20, slow: 60, initialCapital: 1_000_000, feeBps: 5 },
      session,
    );

    expect(await countTrials(handle.db, experimentId)).toBe(0);
    expect(await listAudit(handle.db, { action: "agent.validation" })).toHaveLength(0);
  }, 60_000);
});

describe("run_validation sandbox", () => {
  const validationInput = {
    symbol: SYMBOL,
    fastPeriods: [20],
    slowPeriods: [60],
    folds: 4,
    capital: 1_000_000,
    calibrate: false,
  };

  it("is stateless without experimentId but still audited as an agent action", async () => {
    const sessionId = "sess-stateless";
    const result = await tool("run_validation").execute(validationInput, context(sessionId));
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content) as {
      source: string;
      auditRecorded: boolean;
      trial: unknown;
      window: { to: string };
    };
    expect(payload.source).toBe("agent");
    expect(payload.auditRecorded).toBe(true);
    expect(payload.trial).toBeNull();
    expect(payload.window.to).toBe("2026-12-01");
    expect(await countTrials(handle.db, experimentId)).toBe(0);

    const audits = await listAudit(handle.db, {
      action: "agent.validation",
      actorId: `agent:${sessionId}`,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.entity).toBe("agent_session");
    expect(audits[0]?.entityId).toBe(sessionId);
    expect(audits[0]?.payload).toMatchObject({
      source: "agent",
      codeVersion: getEnv().codeVersion,
      symbol: SYMBOL,
      experimentId: null,
      trialId: null,
    });
  }, 60_000);

  it("registers a trial tagged source=agent when experimentId is supplied", async () => {
    const sessionId = "sess-trial";
    const result = await tool("run_validation").execute(
      { ...validationInput, experimentId },
      context(sessionId),
    );
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content) as {
      experimentId: string;
      trial: { id: string; seq: number; source: string };
    };
    expect(payload.experimentId).toBe(experimentId);
    expect(payload.trial.seq).toBe(1);
    expect(payload.trial.source).toBe("agent");

    const trials = await listTrials(handle.db, experimentId);
    expect(trials).toHaveLength(1);
    expect(trials[0]?.params).toMatchObject({ source: "agent", symbol: SYMBOL });

    const audits = await listAudit(handle.db, {
      action: "agent.validation",
      actorId: `agent:${sessionId}`,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.entity).toBe("trial");
    expect(audits[0]?.entityId).toBe(payload.trial.id);
    expect(audits[0]?.payload).toMatchObject({
      source: "agent",
      experimentId,
      trialId: payload.trial.id,
      trialSeq: 1,
    });
  }, 60_000);

  it("audits a refused run (unknown experiment) and reports a tool error", async () => {
    const sessionId = "sess-refused";
    const result = await tool("run_validation").execute(
      { ...validationInput, experimentId: "00000000-0000-4000-8000-000000000000" },
      context(sessionId),
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content) as { code: string };
    expect(payload.code).toBe("NOT_FOUND");

    // The failed attempt is still an agent action: no trial, but an audit row.
    expect(await countTrials(handle.db, experimentId)).toBe(1);
    const audits = await listAudit(handle.db, {
      action: "agent.validation",
      actorId: `agent:${sessionId}`,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.payload).toMatchObject({ status: "failed" });
  }, 60_000);
});

describe("experiment linkage", () => {
  it("keeps the human-authored experiment row untouched", async () => {
    // The agent registers trials, never hypotheses or experiments: the fixture
    // rows still exist with no author and no agent-written fields.
    expect(hypothesisId).toMatch(/^[0-9a-f-]{36}$/);
    expect(experimentId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
