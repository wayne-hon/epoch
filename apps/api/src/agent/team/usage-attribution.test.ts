import { type CompletionRequest, type JsonObject, MOCK_MODEL, type StreamFn } from "@epoch/agent";
import { describe, expect, it } from "vitest";
import {
  createAgentRoleRunner,
  type FactCheckResult,
  type Finding,
  type FrozenDataContract,
  type GateCallback,
  type HypothesisSpec,
  type PortfolioDecision,
  type ReplicationResult,
  type RoleCallUsage,
  type RoleName,
  type RoleRunner,
  type StrategySpec,
  type TeamGates,
  TeamOrchestrator,
  type TeamRoleUsageEvent,
} from "./index";

/**
 * Role-attributed usage accounting for the research team.
 *
 * Two layers are covered: the production role runner measures each call's spend
 * (provider usage when reported, a character estimate otherwise) and hands it to
 * the observer; the orchestrator stamps the run id — the only attribution a team
 * run has, since it has no chat session — and must never let accounting failures
 * change a verdict.
 */

const DATA_CONTRACT: FrozenDataContract = {
  id: "cn-daily-2018-2025",
  symbol: "600519.SH",
  interval: "1d",
  fields: ["open", "high", "low", "close", "volume"],
  from: "2018-01-01",
  to: "2025-12-31",
  adjustment: "qfq",
  frozen: true,
};

function makeHypothesis(): HypothesisSpec {
  return {
    economicClaim:
      "When the 20-day SMA crosses above the 50-day SMA, next-day returns are positive.",
    dependentVariable: "next-day close-to-close return",
    predictors: ["sma20", "sma50"],
    sample: { universe: "600519.SH", start: "2018-01-01", end: "2025-12-31", frequency: "1d" },
    nullHypothesis: "The SMA crossover signal has no relationship with next-day returns.",
  };
}

function makeStrategy(): StrategySpec {
  return {
    name: "SMA 20/50 long-only",
    thesis: "Trend continuation after a golden cross.",
    entryRules: ["Close > SMA20 and SMA20 > SMA50"],
    exitRules: ["Close < SMA20"],
    parameters: {},
    dataContractId: DATA_CONTRACT.id,
    riskControls: [],
  };
}

function makeReplication(): ReplicationResult {
  return {
    roundTripResult: {
      bars: 1_900,
      trades: 42,
      sharpe: 0.71,
      totalReturn: 0.23,
      notes: "independent reproduction",
    },
    reproduced: true,
    consistentWithImplementer: true,
    evidenceSufficient: true,
    refutations: [],
  };
}

function makeFactCheck(): FactCheckResult {
  return { verified: true, issues: [], missingEvidence: [] };
}

function makePortfolio(): PortfolioDecision {
  return {
    decision: "include",
    weight: 0.05,
    rationale: "Small weight fits the book.",
    riskFlags: [],
  };
}

function approveGates(): TeamGates {
  const approve: GateCallback = () => ({ approved: true });
  return { hypothesis: approve, final: approve };
}

function scriptedOutputs(): Record<RoleName, unknown> {
  return {
    proposer: makeHypothesis(),
    implementer: makeStrategy(),
    critic: [] as Finding[],
    replicator: makeReplication(),
    factChecker: makeFactCheck(),
    portfolioManager: makePortfolio(),
  };
}

describe("createAgentRoleRunner usage observer", () => {
  it("reports provider-reported usage for the role call", async () => {
    const streamFn: StreamFn = async function* (_request: CompletionRequest) {
      yield { type: "text_delta", delta: JSON.stringify(makeHypothesis()) };
      yield { type: "done", stopReason: "stop", usage: { input: 3, output: 2, totalTokens: 5 } };
    };
    const runner = createAgentRoleRunner({ model: MOCK_MODEL, streamFn });
    const seen: RoleCallUsage[] = [];

    await runner(
      "proposer",
      "prompt",
      { role: "proposer", input: { question: "q" } } satisfies {
        role: RoleName;
        input: JsonObject;
      },
      (usage) => {
        seen.push(usage);
      },
    );

    expect(seen).toEqual([
      {
        role: "proposer",
        task: "reason",
        model: MOCK_MODEL.id,
        tokens: 5,
        estimated: false,
      },
    ]);
  });

  it("estimates from characters when the provider omits usage", async () => {
    const streamFn: StreamFn = async function* (_request: CompletionRequest) {
      yield { type: "text_delta", delta: JSON.stringify(makeHypothesis()) };
      yield { type: "done", stopReason: "stop" };
    };
    const runner = createAgentRoleRunner({ model: MOCK_MODEL, streamFn });
    const seen: RoleCallUsage[] = [];

    await runner("proposer", "prompt", { role: "proposer", input: { question: "q" } }, (usage) => {
      seen.push(usage);
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.estimated).toBe(true);
    expect(seen[0]?.tokens).toBeGreaterThan(0);
  });

  it("takes the call's own routed model id, not the default", async () => {
    const streamFn: StreamFn = async function* (_request: CompletionRequest) {
      yield { type: "text_delta", delta: JSON.stringify(makeHypothesis()) };
      yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
    };
    const runner = createAgentRoleRunner({
      model: MOCK_MODEL,
      streamFn,
      routing: {
        enabled: true,
        env: { AGENT_MODEL: MOCK_MODEL.id, AGENT_DEEP_MODEL: "deep-model" },
      },
    });
    const seen: RoleCallUsage[] = [];

    await runner("proposer", "prompt", { role: "proposer", input: { question: "q" } }, (usage) => {
      seen.push(usage);
    });

    expect(seen[0]?.model).toBe("deep-model");
    expect(seen[0]?.tokens).toBe(2);
  });

  it("never turns a failing observer into a failed role call", async () => {
    const streamFn: StreamFn = async function* (_request: CompletionRequest) {
      yield { type: "text_delta", delta: JSON.stringify(makeHypothesis()) };
      yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1, totalTokens: 2 } };
    };
    const runner = createAgentRoleRunner({ model: MOCK_MODEL, streamFn });

    const output = await runner(
      "proposer",
      "prompt",
      { role: "proposer", input: { question: "q" } },
      () => {
        throw new Error("ledger unavailable");
      },
    );

    expect(JSON.parse(String(output))).toEqual(makeHypothesis());
  });
});

describe("TeamOrchestrator role usage attribution", () => {
  function orchestratorWith(
    outputs: Record<RoleName, unknown>,
    onRoleUsage: (event: TeamRoleUsageEvent) => void | Promise<void>,
    runIds: string[] = [],
  ): TeamOrchestrator {
    const runner: RoleRunner = async (role, _prompt, _context, onUsage) => {
      // The production runner measures the call; this fake reports a fixed
      // measurement so the orchestrator wiring is what is under test.
      await onUsage?.({
        role,
        task: "reason",
        model: `model-${role}`,
        tokens: 7,
        estimated: false,
      });
      return outputs[role];
    };
    let next = 0;
    return new TeamOrchestrator({
      runner,
      dataContract: DATA_CONTRACT,
      gates: approveGates(),
      createRunId: () => runIds[next++] ?? `run-usage-${next}`,
      onRoleUsage,
    });
  }

  it("stamps every role call with the run id", async () => {
    const events: TeamRoleUsageEvent[] = [];
    const orchestrator = orchestratorWith(
      scriptedOutputs(),
      (event) => {
        events.push(event);
      },
      ["run-usage-test"],
    );

    const result = await orchestrator.run({ question: "Does the signal survive costs?" });

    expect(result.status).toBe("completed");
    expect(events.map((event) => event.role)).toEqual([
      "proposer",
      "implementer",
      "critic",
      "replicator",
      "factChecker",
      "portfolioManager",
    ]);
    expect(events.every((event) => event.runId === "run-usage-test")).toBe(true);
    expect(events.every((event) => event.tokens === 7 && event.estimated === false)).toBe(true);
    expect(events[0]?.model).toBe("model-proposer");
  });

  it("does not fail the run when the accounting sink throws", async () => {
    const orchestrator = orchestratorWith(scriptedOutputs(), () => {
      throw new Error("ledger write failed");
    });

    const result = await orchestrator.run({ question: "Does the signal survive costs?" });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("pass");
    expect(result.roleCalls).toBe(6);
  });

  it("does not fail the run when the accounting sink rejects asynchronously", async () => {
    const orchestrator = orchestratorWith(scriptedOutputs(), async () => {
      throw new Error("ledger write failed asynchronously");
    });

    const result = await orchestrator.run({ question: "Does the signal survive costs?" });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("pass");
  });
});
