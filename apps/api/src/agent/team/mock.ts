import type { JsonObject } from "@epoch/agent";
import type { RoleName, RoleRunner } from "./types";

/**
 * Deterministic team runner for the demo provider.
 *
 * The scripted market provider in `@epoch/agent` answers market questions and
 * cannot produce the JSON artifacts the research team expects, so a team run on
 * the mock provider would always fail schema validation. This runner fills that
 * gap for local demos and tests: it scripts one valid artifact per role and is
 * explicit about the fact that no data or backtest was actually executed.
 *
 * It exists only for wiring and is never used with a real provider — a real
 * provider goes through `createAgentRoleRunner` instead.
 */

/** Matches `DEFAULT_TEAM_DATA_CONTRACT.id`; the implementer must echo it back. */
const DEMO_SAMPLE = {
  universe: "600519.SH",
  start: "2018-01-01",
  end: "2025-12-31",
  frequency: "1d",
} as const;

function readString(input: JsonObject, key: string): string | null {
  const value = input[key];
  return typeof value === "string" ? value : null;
}

function readContractId(input: JsonObject): string {
  const contract = input.dataContract;
  if (
    contract !== null &&
    typeof contract === "object" &&
    !Array.isArray(contract) &&
    typeof contract.id === "string"
  ) {
    return contract.id;
  }
  return "unknown-contract";
}

function proposerOutput(input: JsonObject): unknown {
  const question = readString(input, "question") ?? "an unspecified research question";
  // `economicClaim` is capped at 2,000 characters by the schema.
  const claim = `Demo hypothesis for: ${question}`.slice(0, 1_900);
  return {
    economicClaim: claim,
    dependentVariable: "next-day close-to-close return",
    predictors: ["sma20", "sma50"],
    sample: { ...DEMO_SAMPLE },
    nullHypothesis: "The signal has no relationship with next-day returns after costs.",
    falsificationTest: "Walk-forward folds with purging; reject if out-of-sample Sharpe <= 0.",
  };
}

function implementerOutput(input: JsonObject): unknown {
  return {
    name: "Demo SMA 20/50 long-only",
    thesis: "Trend continuation after a golden cross (deterministic demo wiring only).",
    entryRules: ["SMA20 > SMA50 and close > SMA20"],
    exitRules: ["Close < SMA20"],
    parameters: { fast: 20, slow: 50, feeBps: 5 },
    dataContractId: readContractId(input),
    riskControls: ["Long only", "One position at a time"],
  };
}

function criticOutput(): unknown {
  return [
    {
      category: "data",
      severity: "low",
      statement:
        "Deterministic demo runner: no market data, backtest or independent reproduction was executed.",
      evidence:
        "The agent service is using the mock provider, so every artifact in this run is scripted.",
    },
  ];
}

function replicatorOutput(): unknown {
  return {
    roundTripResult: {
      bars: 0,
      trades: 0,
      sharpe: null,
      totalReturn: null,
      notes: "DEMO runner: no independent backtest was executed.",
    },
    reproduced: false,
    consistentWithImplementer: false,
    evidenceSufficient: false,
    refutations: [],
  };
}

function factCheckerOutput(): unknown {
  return {
    verified: false,
    issues: ["Deterministic demo runner: no market data, code or backtest output exists to audit."],
    missingEvidence: [
      "Frozen-data snapshot / checksum proving which bars were used",
      "Independent replication statistics (bars, trades, Sharpe, costs)",
    ],
  };
}

function portfolioManagerOutput(): unknown {
  // `weight` is intentionally omitted: there is no portfolio or sizing evidence
  // in a demo run, so inventing one would be exactly the failure this role exists
  // to prevent.
  return {
    decision: "park",
    rationale:
      "No verified evidence and no portfolio data in this run; park instead of sizing an unverified candidate.",
    riskFlags: ["no-verified-evidence", "no-portfolio-data", "demo-runner"],
  };
}

/**
 * Scripted `RoleRunner` for the mock provider.
 *
 * Every role gets a fresh, schema-valid answer built only from its own isolated
 * input, exactly like the production runner. The replicator deliberately reports
 * that the evidence is insufficient, so aggregation fails closed with
 * `no_trade` instead of pretending synthetic output is tradable evidence.
 */
export function createMockRoleRunner(): RoleRunner {
  return async (role: RoleName, _prompt, context) => {
    switch (role) {
      case "proposer":
        return proposerOutput(context.input);
      case "implementer":
        return implementerOutput(context.input);
      case "critic":
        return criticOutput();
      case "replicator":
        return replicatorOutput();
      case "factChecker":
        return factCheckerOutput();
      case "portfolioManager":
        return portfolioManagerOutput();
    }
  };
}
