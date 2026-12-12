import { type CompletionRequest, MOCK_MODEL, type StreamFn } from "@epoch/agent";
import { describe, expect, it } from "vitest";
import {
  aggregateVerdict,
  createAgentRoleRunner,
  type FactCheckResult,
  type Finding,
  type FrozenDataContract,
  type GateCallback,
  type GateRequest,
  type HypothesisSpec,
  type PortfolioDecision,
  type PortfolioProvider,
  type ReplicationResult,
  type RoleName,
  type RoleRunner,
  type StrategySpec,
  type TeamGates,
  TeamOrchestrator,
} from "./index";

/**
 * All tests use a scripted fake `RoleRunner`; no network, no provider and no
 * real LLM is involved. A role's output is just JSON in, JSON out.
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
      "When the 20-day SMA crosses above the 50-day SMA, the next-day return of the stock is positive.",
    dependentVariable: "next-day close-to-close return",
    predictors: ["sma20", "sma50"],
    sample: {
      universe: "600519.SH",
      start: "2018-01-01",
      end: "2025-12-31",
      frequency: "1d",
    },
    nullHypothesis: "The SMA crossover signal has no relationship with next-day returns.",
    falsificationTest: "Walk-forward folds with purging; reject if out-of-sample Sharpe <= 0.",
  };
}

function makeStrategy(): StrategySpec {
  return {
    name: "SMA 20/50 long-only",
    thesis: "Trend continuation after a golden cross.",
    entryRules: ["Close > SMA20 and SMA20 > SMA50"],
    exitRules: ["Close < SMA20"],
    parameters: { fast: 20, slow: 50, feeBps: 5 },
    dataContractId: DATA_CONTRACT.id,
    riskControls: ["Long only", "One position at a time"],
  };
}

function makeReplication(overrides: Partial<ReplicationResult> = {}): ReplicationResult {
  return {
    roundTripResult: {
      bars: 1_900,
      trades: 42,
      sharpe: 0.71,
      totalReturn: 0.23,
      notes: "independent implementation from the hypothesis only",
    },
    reproduced: true,
    consistentWithImplementer: true,
    evidenceSufficient: true,
    refutations: [],
    ...overrides,
  };
}

function makeFactCheck(overrides: Partial<FactCheckResult> = {}): FactCheckResult {
  return {
    verified: true,
    issues: [],
    missingEvidence: [],
    ...overrides,
  };
}

function makePortfolio(overrides: Partial<PortfolioDecision> = {}): PortfolioDecision {
  return {
    decision: "include",
    weight: 0.05,
    rationale: "Fits the book inside the single-name limit with a small weight.",
    riskFlags: [],
    ...overrides,
  };
}

const HIGH_LOOKAHEAD_FINDING: Finding = {
  category: "lookahead",
  severity: "high",
  statement: "The entry rule reads the close of the same bar it trades on.",
  evidence: "Entry uses close[t] but fills at close[t]; the fill must be open[t+1].",
};

interface RunCall {
  role: RoleName;
  prompt: string;
  context: { role: RoleName; input: Record<string, unknown> };
}

interface FakeRunner {
  runner: RoleRunner;
  calls: RunCall[];
}

/**
 * Scripted outputs. The two evidence-review roles default to compliant outputs
 * so every pipeline test only has to script the stage it is actually testing.
 */
function createFakeRunner(outputs: Partial<Record<RoleName, unknown>>): FakeRunner {
  const scripted: Partial<Record<RoleName, unknown>> = {
    factChecker: makeFactCheck(),
    portfolioManager: makePortfolio(),
    ...outputs,
  };
  const calls: RunCall[] = [];
  const runner: RoleRunner = async (role, prompt, context) => {
    calls.push({ role, prompt, context });
    if (!(role in scripted)) throw new Error(`no scripted output for role ${role}`);
    return scripted[role];
  };
  return { runner, calls };
}

function approveGates(): { gates: TeamGates; requests: GateRequest[] } {
  const requests: GateRequest[] = [];
  const approve: GateCallback = (request) => {
    requests.push(request);
    return { approved: true, reason: "approved in test" };
  };
  return { gates: { hypothesis: approve, final: approve }, requests };
}

function makeOrchestrator(
  runner: RoleRunner,
  gates?: Partial<TeamGates>,
  dataContract: FrozenDataContract = DATA_CONTRACT,
  portfolioProvider?: PortfolioProvider,
): TeamOrchestrator {
  return new TeamOrchestrator({
    runner,
    dataContract,
    gates,
    portfolioProvider,
    createRunId: () => "run-test",
  });
}

const QUESTION = "Does an SMA golden cross predict positive next-day returns?";

describe("TeamOrchestrator", () => {
  it("runs proposer -> gate 1 -> implementer -> critic -> replicator -> factChecker -> portfolioManager -> gate 2 and passes", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const { gates, requests } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("pass");
    expect(result.stage).toBe("aggregation");
    expect(result.roleCalls).toBe(6);
    expect(calls.map((call) => call.role)).toEqual([
      "proposer",
      "implementer",
      "critic",
      "replicator",
      "factChecker",
      "portfolioManager",
    ]);
    expect(result.hypothesis?.economicClaim).toContain("SMA");
    expect(result.strategy?.dataContractId).toBe(DATA_CONTRACT.id);
    expect(result.findings).toEqual([]);
    expect(result.replication?.roundTripResult.trades).toBe(42);
    expect(result.factCheck).toEqual(makeFactCheck());
    expect(result.portfolio).toEqual(makePortfolio());
    expect(result.dissent).toEqual([]);
    expect(result.gates.map((gate) => gate.gate)).toEqual(["hypothesis", "final"]);
    expect(requests.map((request) => request.gate)).toEqual(["hypothesis", "final"]);
    expect(result.reason).toContain("Passed");
  });

  it("fails closed when no human gate is configured", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const orchestrator = makeOrchestrator(runner);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("halted");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("hypothesis_gate");
    expect(result.roleCalls).toBe(1);
    expect(calls.map((call) => call.role)).toEqual(["proposer"]);
    expect(result.gates).toHaveLength(1);
    expect(result.gates[0]?.approved).toBe(false);
    expect(result.reason).toContain("failing closed");
    expect(result.reason).toContain("不交易");
  });

  it("halts with no_trade when the hypothesis gate rejects", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const gates: TeamGates = {
      hypothesis: () => ({ approved: false, reason: "the claim is not falsifiable" }),
      final: () => ({ approved: true }),
    };
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("halted");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("hypothesis_gate");
    expect(result.roleCalls).toBe(1);
    expect(calls.map((call) => call.role)).toEqual(["proposer"]);
    expect(result.reason).toContain("the claim is not falsifiable");
    expect(result.reason).toContain("不交易");
    expect(result.strategy).toBeNull();
  });

  it("fails the run when the proposer returns an invalid hypothesis schema", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: {
        economicClaim: "SMA crossover works",
        dependentVariable: "return",
        predictors: [],
        sample: { universe: "600519.SH", start: "2018-01-01", end: "2025-12-31" },
        nullHypothesis: "no effect",
      },
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const { gates, requests } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("failed");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("proposer");
    expect(result.roleCalls).toBe(1);
    expect(calls.map((call) => call.role)).toEqual(["proposer"]);
    expect(result.gates).toEqual([]);
    expect(requests).toEqual([]);
    expect(result.reason).toContain("schema");
    expect(result.reason).toContain("不交易");
  });

  it("rejects when the critic reports an unresolved high-severity finding", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [HIGH_LOOKAHEAD_FINDING],
      replicator: makeReplication(),
    });
    const { gates, requests } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("reject");
    expect(result.reason).toContain("high-severity");
    expect(result.reason).toContain("lookahead");
    expect(result.findings).toHaveLength(1);

    const finalRequest = requests.find((request) => request.gate === "final");
    expect(finalRequest?.gate).toBe("final");
    if (finalRequest?.gate === "final") {
      expect(finalRequest.verdict).toBe("reject");
    }
  });

  it("returns no_trade when replication evidence is insufficient", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication({ evidenceSufficient: false, reproduced: false }),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("no_trade");
    expect(result.reason).toContain("Insufficient evidence");
    expect(result.reason).toContain("不交易");
  });

  it("passes when replication rebuts the only high-severity finding", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [HIGH_LOOKAHEAD_FINDING],
      replicator: makeReplication({
        refutations: [{ category: "lookahead", reason: "independent run fills on next open" }],
      }),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("pass");
    expect(result.reason).toContain("Passed");
  });

  it("gives every role a fresh, isolated context without shared transcripts", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [HIGH_LOOKAHEAD_FINDING],
      replicator: makeReplication(),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });
    expect(result.status).toBe("completed");

    // Six calls, six distinct context objects.
    expect(calls).toHaveLength(6);
    expect(new Set(calls.map((call) => call.context)).size).toBe(6);
    expect(new Set(calls.map((call) => call.prompt)).size).toBe(6);

    for (const call of calls) {
      expect(Object.keys(call.context).sort()).toEqual(["input", "role"]);
      expect(call.context.role).toBe(call.role);
      // No transcript, message history or tool state crosses the boundary.
      expect(JSON.stringify(call.context)).not.toContain('"messages"');
      expect(JSON.stringify(call.context)).not.toContain('"toolResult"');
    }

    // Each role sees exactly the structured JSON it is allowed to see.
    expect(Object.keys(calls[0]!.context.input)).toEqual(["question"]);
    expect(Object.keys(calls[1]!.context.input)).toEqual(["hypothesis", "dataContract"]);
    expect(Object.keys(calls[2]!.context.input)).toEqual([
      "hypothesis",
      "dataContract",
      "strategy",
      "results",
    ]);
    expect(Object.keys(calls[3]!.context.input)).toEqual(["hypothesis", "dataContract"]);
    expect(Object.keys(calls[4]!.context.input)).toEqual([
      "hypothesis",
      "dataContract",
      "strategy",
      "replication",
    ]);
    expect(Object.keys(calls[5]!.context.input)).toEqual([
      "strategy",
      "factCheck",
      "existingPortfolio",
    ]);

    // The replicator must never see the implementation or the critic's findings.
    const replicatorJson = JSON.stringify(calls[3]!.context);
    expect(replicatorJson).not.toContain(makeStrategy().name);
    expect(replicatorJson).not.toContain("lookahead");
    expect(calls[3]!.context.input).not.toHaveProperty("strategy");
    expect(calls[3]!.context.input).not.toHaveProperty("findings");

    // The fact-checker adjudicates evidence: it sees the artifacts but not the
    // critic's findings (it must not outsource its judgement to the red team).
    const factCheckerJson = JSON.stringify(calls[4]!.context);
    expect(calls[4]!.context.input).not.toHaveProperty("findings");
    expect(factCheckerJson).not.toContain("lookahead");

    // The portfolio manager decides on construction/risk only: no replication
    // transcript, no findings, and an explicit null portfolio (no data this round).
    expect(calls[5]!.context.input).not.toHaveProperty("replication");
    expect(calls[5]!.context.input).not.toHaveProperty("findings");
    expect(calls[5]!.context.input.existingPortfolio).toBeNull();

    // Contexts are deep clones: mutating one role's input cannot leak into another.
    expect(calls[1]!.context.input).not.toBe(calls[2]!.context.input);
    expect(calls[1]!.context.input.hypothesis).not.toBe(calls[2]!.context.input.hypothesis);
    expect(calls[1]!.context.input.hypothesis).toEqual(makeHypothesis());
  });

  it("fails the implementer when it drifts from the frozen data contract", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: { ...makeStrategy(), dataContractId: "some-other-dataset" },
      critic: [],
      replicator: makeReplication(),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("failed");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("implementer");
    expect(calls.map((call) => call.role)).toEqual(["proposer", "implementer"]);
    expect(result.reason).toContain("frozen contract");
  });

  it("rejects when independent replication disagrees with the implementer", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication({ consistentWithImplementer: false }),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("reject");
    expect(result.reason).toContain("disagrees");
  });

  it("halts with no_trade when the final human gate denies approval", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const gates: TeamGates = {
      hypothesis: () => ({ approved: true }),
      final: () => ({ approved: false, reason: "risk team wants a longer sample" }),
    };
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("halted");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("final_gate");
    expect(calls.map((call) => call.role)).toEqual([
      "proposer",
      "implementer",
      "critic",
      "replicator",
      "factChecker",
      "portfolioManager",
    ]);
    expect(result.reason).toContain("risk team wants a longer sample");
    expect(result.reason).toContain("不交易");
  });

  it("rejects when the fact-checker cannot verify the evidence", async () => {
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
      factChecker: makeFactCheck({
        verified: false,
        issues: ["The replication's cost assumption is not documented."],
        missingEvidence: ["Fee model and slippage parameters"],
      }),
      portfolioManager: makePortfolio(),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("reject");
    expect(result.stage).toBe("aggregation");
    expect(result.reason).toContain("fact-check");
    expect(result.reason).toContain("Fee model");
    expect(result.factCheck?.verified).toBe(false);
    expect(calls.map((call) => call.role)).toContain("factChecker");
    expect(calls.map((call) => call.role)).toContain("portfolioManager");
  });

  it("fails closed when the fact-checker claims verified while listing missing evidence", async () => {
    // A "verified" answer with missing evidence is self-contradictory: the schema
    // rejects it, so a guessed approval can never reach the aggregator.
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
      factChecker: { verified: true, issues: [], missingEvidence: ["Independent trade list"] },
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("failed");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("aggregation");
    expect(result.roleCalls).toBe(5);
    expect(result.reason).toContain("factChecker");
    expect(result.reason).toContain("missing evidence");
    expect(result.reason).toContain("不交易");
    expect(result.dissent).toEqual([]);
  });

  it("rejects when the portfolio manager rejects the candidate", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
      portfolioManager: makePortfolio({
        decision: "reject",
        weight: undefined,
        rationale: "Correlated with three existing legs; adds concentration, not alpha.",
        riskFlags: ["concentration", "correlation"],
      }),
    });
    const { gates, requests } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("reject");
    expect(result.reason).toContain("portfolio review");
    expect(result.reason).toContain("Correlated with three existing legs");
    expect(result.portfolio?.decision).toBe("reject");
    // The fact-checker verified the evidence and is recorded as a minority view.
    expect(result.dissent.map((entry) => entry.role)).toEqual(["factChecker"]);

    const finalRequest = requests.find((request) => request.gate === "final");
    if (finalRequest?.gate === "final") {
      expect(finalRequest.verdict).toBe("reject");
      expect(finalRequest.portfolio?.decision).toBe("reject");
    }
  });

  it("returns no_trade when the portfolio manager parks the candidate", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
      portfolioManager: makePortfolio({
        decision: "park",
        weight: undefined,
        rationale: "Needs a second dataset before any size is allocated.",
        riskFlags: ["single-sample"],
      }),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("no_trade");
    expect(result.reason).toContain("parked");
    expect(result.reason).toContain("不交易");
    expect(result.portfolio?.weight).toBeUndefined();
  });

  it("hands the injected portfolio provider's book to the portfolio manager", async () => {
    // The orchestrator never reads the database itself: the API injects a
    // provider that resolves the latest stored snapshot (or an explicit id).
    let seenRequest: Parameters<PortfolioProvider>[0] | undefined;
    const book = {
      asOf: "2026-06-30",
      nav: 1_000_000,
      positions: [
        { symbol: "600519.SH", weight: 0.35, shares: 200 },
        { symbol: "300750.SZ", weight: 0.25, marketValue: 250_000 },
      ],
    };
    const portfolioProvider: PortfolioProvider = (request) => {
      seenRequest = request;
      return book;
    };
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates, DATA_CONTRACT, portfolioProvider);

    const result = await orchestrator.run({
      question: QUESTION,
      portfolioSnapshotId: "snapshot-1",
    });

    expect(result.status).toBe("completed");
    expect(seenRequest?.portfolioSnapshotId).toBe("snapshot-1");
    // The role sees only the state of the book: asOf, NAV and positions.
    expect(calls[5]!.context.input.existingPortfolio).toEqual(book);
    expect(Object.keys(calls[5]!.context.input).sort()).toEqual([
      "existingPortfolio",
      "factCheck",
      "strategy",
    ]);
    // Nothing about the lookup leaks into the other roles' isolated inputs.
    expect(calls[4]!.context.input).not.toHaveProperty("existingPortfolio");
  });

  it("keeps existingPortfolio null when the provider reports no portfolio data", async () => {
    const portfolioProvider: PortfolioProvider = () => null;
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
      // No weight: without a book there is nothing to size against.
      portfolioManager: makePortfolio({ decision: "park", weight: undefined }),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates, DATA_CONTRACT, portfolioProvider);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("completed");
    expect(result.verdict).toBe("no_trade");
    expect(calls[5]!.context.input.existingPortfolio).toBeNull();
    expect(result.portfolio?.weight).toBeUndefined();
  });

  it("prefers an explicit request portfolio and never calls the provider", async () => {
    let providerCalls = 0;
    const portfolioProvider: PortfolioProvider = () => {
      providerCalls += 1;
      return null;
    };
    const explicit = {
      asOf: "2026-05-29",
      nav: 500_000,
      positions: [{ symbol: "600519.SH", weight: 0.5 }],
    };
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates, DATA_CONTRACT, portfolioProvider);

    await orchestrator.run({ question: QUESTION, portfolio: explicit });

    expect(providerCalls).toBe(0);
    expect(calls[5]!.context.input.existingPortfolio).toEqual(explicit);
  });

  it("fails the run closed when the portfolio lookup throws", async () => {
    const portfolioProvider: PortfolioProvider = () => {
      throw new Error("snapshot store unavailable");
    };
    const { runner, calls } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication(),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates, DATA_CONTRACT, portfolioProvider);

    const result = await orchestrator.run({ question: QUESTION });

    // Silently substituting null would let the role decide on data it never got.
    expect(result.status).toBe("failed");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("aggregation");
    expect(result.reason).toContain("Portfolio lookup failed");
    expect(result.reason).toContain("不交易");
    expect(result.roleCalls).toBe(5);
    expect(calls.map((call) => call.role)).toEqual([
      "proposer",
      "implementer",
      "critic",
      "replicator",
      "factChecker",
    ]);
  });

  it("records the critic's minority opinion when replication rebuts its only high finding", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [HIGH_LOOKAHEAD_FINDING],
      replicator: makeReplication({
        refutations: [{ category: "lookahead", reason: "independent run fills on next open" }],
      }),
    });
    const { gates, requests } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.verdict).toBe("pass");
    expect(result.dissent).toHaveLength(1);
    expect(result.dissent[0]?.role).toBe("critic");
    expect(result.dissent[0]?.verdict).toBe("reject");
    expect(result.dissent[0]?.reason).toContain("high-severity");

    // The human at gate 2 sees the minority opinion; it is evidence, not a vote.
    const finalRequest = requests.find((request) => request.gate === "final");
    if (finalRequest?.gate === "final") {
      expect(finalRequest.verdict).toBe("pass");
      expect(finalRequest.dissent.map((entry) => entry.role)).toEqual(["critic"]);
    }
  });

  it("records every adjudicating role whose stance differs from the verdict", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [],
      replicator: makeReplication({ consistentWithImplementer: false }),
      factChecker: makeFactCheck(),
      portfolioManager: makePortfolio({ decision: "include" }),
    });
    const { gates } = approveGates();
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.verdict).toBe("reject");
    expect(result.dissent.map((entry) => entry.role)).toEqual(["factChecker", "portfolioManager"]);
    expect(result.dissent.map((entry) => entry.verdict)).toEqual(["pass", "pass"]);
  });

  it("keeps gate 2 as the deciding authority when a passing verdict is denied", async () => {
    const { runner } = createFakeRunner({
      proposer: makeHypothesis(),
      implementer: makeStrategy(),
      critic: [HIGH_LOOKAHEAD_FINDING],
      replicator: makeReplication({
        refutations: [{ category: "lookahead", reason: "independent run fills on next open" }],
      }),
    });
    const gates: TeamGates = {
      hypothesis: () => ({ approved: true }),
      final: () => ({ approved: false, reason: "want a longer out-of-sample window" }),
    };
    const orchestrator = makeOrchestrator(runner, gates);

    const result = await orchestrator.run({ question: QUESTION });

    expect(result.status).toBe("halted");
    expect(result.verdict).toBe("no_trade");
    expect(result.stage).toBe("final_gate");
    // The minority record survives the human override: it documents that the
    // team's aggregated verdict was pass while the critic wanted a reject.
    expect(result.dissent.map((entry) => entry.role)).toEqual(["critic"]);
    expect(result.reason).toContain("want a longer out-of-sample window");
  });
});

describe("createAgentRoleRunner", () => {
  it("starts every role with a brand-new agent transcript", async () => {
    const requests: CompletionRequest[] = [];
    const streamFn: StreamFn = async function* (request) {
      requests.push(request);
      yield { type: "text_delta", delta: JSON.stringify(makeHypothesis()) };
      yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
    };
    const runner = createAgentRoleRunner({ model: MOCK_MODEL, streamFn });

    const first = await runner("proposer", "first prompt", {
      role: "proposer",
      input: { question: "q1" },
    });
    const second = await runner("proposer", "second prompt", {
      role: "proposer",
      input: { question: "q2" },
    });

    expect(JSON.parse(String(first))).toEqual(makeHypothesis());
    expect(JSON.parse(String(second))).toEqual(makeHypothesis());
    // A new Agent per call: no assistant/tool history is carried between roles.
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.messages.map((message) => message.role)).toEqual(["system", "user"]);
    }
    expect(requests[0]!.messages[0]?.content).toContain("PROPOSER");
  });
});

describe("aggregateVerdict", () => {
  it("prefers reject over no_trade when a high finding is unresolved", () => {
    const decision = aggregateVerdict({
      findings: [HIGH_LOOKAHEAD_FINDING],
      replication: makeReplication({ evidenceSufficient: false, reproduced: false }),
    });

    expect(decision.verdict).toBe("reject");
    expect(decision.unresolvedHigh).toHaveLength(1);
  });

  it("does not let an untrustworthy replication rebut a high finding", () => {
    const decision = aggregateVerdict({
      findings: [HIGH_LOOKAHEAD_FINDING],
      replication: makeReplication({
        evidenceSufficient: false,
        refutations: [{ category: "lookahead", reason: "claimed but unproven" }],
      }),
    });

    expect(decision.verdict).toBe("reject");
    expect(decision.refutedHigh).toEqual([]);
  });

  it("returns no_trade with an explicit no-trade reason when evidence is missing", () => {
    const decision = aggregateVerdict({ findings: [], replication: null });

    expect(decision.verdict).toBe("no_trade");
    expect(decision.reason).toContain("No trade (不交易)");
  });

  it("rejects when the fact-checker denies verification of sufficient evidence", () => {
    const decision = aggregateVerdict({
      findings: [],
      replication: makeReplication(),
      factCheck: makeFactCheck({ verified: false, missingEvidence: ["trade list"] }),
    });

    expect(decision.verdict).toBe("reject");
    expect(decision.reason).toContain("fact-check");
    expect(decision.dissent).toEqual([]);
  });

  it("keeps no_trade instead of reject when replication evidence is insufficient", () => {
    // Documented precedence: "cannot tell" wins over downstream rejections.
    const decision = aggregateVerdict({
      findings: [],
      replication: makeReplication({ evidenceSufficient: false }),
      factCheck: makeFactCheck({ verified: false }),
      portfolio: makePortfolio({ decision: "reject" }),
    });

    expect(decision.verdict).toBe("no_trade");
    expect(decision.dissent.map((entry) => entry.role)).toEqual([
      "factChecker",
      "portfolioManager",
    ]);
  });

  it("returns no_trade when the portfolio manager parks the candidate", () => {
    const decision = aggregateVerdict({
      findings: [],
      replication: makeReplication(),
      factCheck: makeFactCheck(),
      portfolio: makePortfolio({ decision: "park", weight: undefined }),
    });

    expect(decision.verdict).toBe("no_trade");
    expect(decision.reason).toContain("parked");
    expect(decision.reason).toContain("不交易");
  });

  it("records the critic's blocking stance as dissent when the verdict is not reject", () => {
    const decision = aggregateVerdict({
      findings: [HIGH_LOOKAHEAD_FINDING],
      replication: makeReplication({
        refutations: [{ category: "lookahead", reason: "independent run fills on next open" }],
      }),
    });

    expect(decision.verdict).toBe("pass");
    expect(decision.dissent).toEqual([
      expect.objectContaining({ role: "critic", verdict: "reject" }),
    ]);
  });
});
