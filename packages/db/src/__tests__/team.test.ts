import type { TeamRunResult } from "@epoch/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { createTeamRun, getTeamRunByRunId, listTeamRuns } from "../repositories/team";
import { users } from "../schema";

/**
 * Integration tests against a real migrated SQLite database (in memory).
 *
 * The run payload is a large jsonb document, so the tests prove the whole
 * evidence trail survives a write/read cycle, and that the unique `run_id`
 * index makes a duplicate store fail instead of silently overwriting history.
 *
 * The owner tests at the bottom insert real `users` rows first: `user_id` is a
 * foreign key, so ownership cannot be faked with an arbitrary string.
 */

function teamResult(runId: string, overrides: Partial<TeamRunResult> = {}): TeamRunResult {
  return {
    runId,
    status: "completed",
    verdict: "pass",
    reason: "Passed after independent replication with no blocking findings.",
    stage: "aggregation",
    hypothesis: {
      id: "hyp-1",
      economicClaim: "Low-volatility A-share large caps earn higher risk-adjusted returns.",
      dependentVariable: "forward 20-day excess return",
      predictors: ["realised_vol_20d", "turnover_20d"],
      sample: {
        universe: "cn-large-cap",
        start: "2018-01-01",
        end: "2025-12-31",
        frequency: "1d",
      },
      nullHypothesis: "Low realised volatility has no predictive power.",
      falsificationTest: "Out-of-sample Sharpe must stay positive after costs.",
    },
    strategy: {
      name: "low-vol long-only",
      hypothesisId: "hyp-1",
      thesis: "Leverage-constrained investors overpay for lottery-like names.",
      entryRules: ["rank by realised_vol_20d ascending", "enter the bottom quintile monthly"],
      exitRules: ["exit when the name leaves the bottom quintile"],
      parameters: { fast: 20, slow: 60, longOnly: true },
      dataContractId: "epoch-demo-cn-1d",
      riskControls: ["max 5% per name", "sector cap 20%"],
    },
    findings: [
      {
        category: "cost",
        severity: "medium",
        statement: "Turnover may erode the premium in small caps.",
        evidence: "Replication cleared costs on large caps only.",
      },
    ],
    replication: {
      roundTripResult: {
        bars: 1800,
        trades: 42,
        sharpe: 0.62,
        totalReturn: 0.18,
        notes: "",
      },
      reproduced: true,
      consistentWithImplementer: true,
      evidenceSufficient: true,
      refutations: [],
    },
    gates: [
      { gate: "hypothesis", approved: true, reason: "approved by human gate" },
      { gate: "final", approved: true, reason: "approved by human gate" },
    ],
    roleCalls: 4,
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Inserts a real `users` row: `team_runs.user_id` is a foreign key. */
async function createUser(db: DatabaseHandle["db"], id: string): Promise<void> {
  await db.insert(users).values({ id, name: id, email: `${id}@example.com` });
}

describe("team runs", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("stores the full result document and reads it back by run id", async () => {
    const result = teamResult("team-completed-1");
    const stored = await createTeamRun(db, {
      question: "Does the low-volatility premium survive costs in A-share large caps?",
      result,
    });

    expect(stored.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored.runId).toBe("team-completed-1");
    expect(stored.hypothesisId).toBeNull();
    // No owner was passed: the row is stored ownerless, which is exactly the
    // legacy shape, and an owner-filtered read must not return it.
    expect(stored.userId).toBeNull();
    expect(stored.status).toBe("completed");
    expect(stored.verdict).toBe("pass");
    expect(stored.stage).toBe("aggregation");
    expect(stored.createdAt).toBeTruthy();
    expect(stored.result).toEqual(result);

    await expect(getTeamRunByRunId(db, "team-completed-1")).resolves.toEqual(stored);
  });

  it("derives status, verdict and stage from the validated result", async () => {
    // A halted run keeps the hypothesis but never produced a strategy or
    // replication; the denormalised columns must reflect the payload, not a
    // separately supplied argument.
    const result = teamResult("team-halted-1", {
      status: "halted",
      verdict: "no_trade",
      reason: "Hypothesis gate denied: not enough evidence. No trade (不交易).",
      stage: "hypothesis_gate",
      strategy: null,
      findings: [],
      replication: null,
      gates: [{ gate: "hypothesis", approved: false, reason: "not enough evidence" }],
      roleCalls: 1,
    });

    const stored = await createTeamRun(db, {
      question: "Should we trade the low-volatility premium this week?",
      hypothesisId: "00000000-0000-4000-8000-000000000001",
      result,
    });

    expect(stored.hypothesisId).toBe("00000000-0000-4000-8000-000000000001");
    expect(stored.status).toBe("halted");
    expect(stored.verdict).toBe("no_trade");
    expect(stored.stage).toBe("hypothesis_gate");
    expect(stored.result).toEqual(result);
  });

  it("rejects a duplicate run id instead of overwriting history", async () => {
    const result = teamResult("team-duplicate-1");
    await createTeamRun(db, { question: "Duplicate guard", result });

    await expect(
      createTeamRun(db, { question: "Duplicate guard, second write", result }),
    ).rejects.toThrow();

    const rows = await listTeamRuns(db, { limit: 500 });
    expect(rows.filter((row) => row.runId === "team-duplicate-1")).toHaveLength(1);
    const [stored] = rows.filter((row) => row.runId === "team-duplicate-1");
    expect(stored?.question).toBe("Duplicate guard");
  });

  it("rejects a result that violates the core contract before writing", async () => {
    const broken = {
      ...teamResult("team-invalid-1"),
      verdict: "buy",
    } as unknown as TeamRunResult;
    await expect(
      createTeamRun(db, { question: "Broken verdict", result: broken }),
    ).rejects.toThrow();

    const missingRunId = {
      ...teamResult("team-invalid-2"),
      runId: "",
    } as unknown as TeamRunResult;
    await expect(
      createTeamRun(db, { question: "Broken run id", result: missingRunId }),
    ).rejects.toThrow();

    await expect(getTeamRunByRunId(db, "team-invalid-1")).resolves.toBeNull();
    await expect(getTeamRunByRunId(db, "team-invalid-2")).resolves.toBeNull();
  });

  it("lists runs newest first and honours the limit", async () => {
    for (const runId of ["team-list-1", "team-list-2", "team-list-3"]) {
      await createTeamRun(db, { question: `List ${runId}`, result: teamResult(runId) });
      await sleep(5);
    }

    const all = await listTeamRuns(db, { limit: 500 });
    const timestamps = all.map((row) => new Date(row.createdAt).getTime());
    expect(timestamps).toEqual([...timestamps].sort((a, b) => b - a));
    expect(all.map((row) => row.runId)).toEqual(
      expect.arrayContaining(["team-list-1", "team-list-2", "team-list-3"]),
    );

    const limited = await listTeamRuns(db, { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited.map((row) => row.runId)).toEqual(all.slice(0, 2).map((row) => row.runId));
    expect((await listTeamRuns(db)).length).toBeGreaterThanOrEqual(3);
  });

  it("scopes a read to its owner and hides runs owned by someone else", async () => {
    await createUser(db, "team-owner-a");
    await createUser(db, "team-owner-b");

    const stored = await createTeamRun(db, {
      question: "Owner A run",
      userId: "team-owner-a",
      result: teamResult("team-owner-a-1"),
    });
    expect(stored.userId).toBe("team-owner-a");

    // The owner sees the run...
    const asOwner = await getTeamRunByRunId(db, "team-owner-a-1", { userId: "team-owner-a" });
    expect(asOwner?.runId).toBe("team-owner-a-1");

    // ...another signed-in user gets null instead of the evidence, and an empty
    // list rather than an error (the API layer maps that to 403/404).
    await expect(
      getTeamRunByRunId(db, "team-owner-a-1", { userId: "team-owner-b" }),
    ).resolves.toBeNull();
    const listedForB = await listTeamRuns(db, { userId: "team-owner-b", limit: 500 });
    expect(listedForB.map((row) => row.runId)).not.toContain("team-owner-a-1");
    expect(listedForB.every((row) => row.userId === "team-owner-b")).toBe(true);

    // Unfiltered reads keep the legacy behaviour for admin/backfill callers.
    const unfiltered = await getTeamRunByRunId(db, "team-owner-a-1");
    expect(unfiltered?.userId).toBe("team-owner-a");
    const all = await listTeamRuns(db, { limit: 500 });
    expect(all.map((row) => row.runId)).toContain("team-owner-a-1");
  });

  it("never matches an ownerless (pre-ownership) row through an owner filter", async () => {
    await createUser(db, "team-owner-c");
    await createTeamRun(db, {
      question: "Legacy ownerless run",
      result: teamResult("team-legacy-1"),
    });

    await expect(
      getTeamRunByRunId(db, "team-legacy-1", { userId: "team-owner-c" }),
    ).resolves.toBeNull();
    const listed = await listTeamRuns(db, { userId: "team-owner-c", limit: 500 });
    expect(listed.map((row) => row.runId)).not.toContain("team-legacy-1");

    // Reachable only through the unfiltered form, which is what lets a backfill
    // find and claim rows written before ownership existed.
    await expect(getTeamRunByRunId(db, "team-legacy-1")).resolves.toMatchObject({
      runId: "team-legacy-1",
      userId: null,
    });
  });

  it("keeps the legacy positional limit form working while callers migrate", async () => {
    const limited = await listTeamRuns(db, 2);
    expect(limited).toHaveLength(2);
  });
});
