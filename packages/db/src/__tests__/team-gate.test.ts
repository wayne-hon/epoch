import type { TeamRunResult } from "@epoch/core";
import {
  appendTeamGate,
  createDatabase,
  createTeamRun,
  type DatabaseHandle,
  getTeamRunByRunId,
} from "@epoch/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "../schema";

let handle: DatabaseHandle;

const result: TeamRunResult = {
  runId: "run-gate-1",
  status: "halted",
  verdict: "no_trade",
  stage: "hypothesis_gate",
  reason: "Awaiting human approval",
  hypothesis: null,
  strategy: null,
  findings: [],
  replication: null,
  gates: [],
  roleCalls: 1,
};

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
});

afterAll(async () => {
  await handle.close();
});

describe("appendTeamGate", () => {
  it("appends a decision and resumes a halted run on final approval", async () => {
    await createTeamRun(handle.db, { question: "test", result });

    const approved = await appendTeamGate(handle.db, "run-gate-1", {
      gate: "final",
      approved: true,
      reason: "evidence reviewed",
    });

    expect(approved?.status).toBe("completed");
    expect(approved?.result.status).toBe("completed");
    expect(approved?.result.gates).toHaveLength(1);
    expect(approved?.result.gates[0]?.approved).toBe(true);
  });

  it("keeps the run halted when the gate rejects", async () => {
    await createTeamRun(handle.db, {
      question: "test reject",
      result: { ...result, runId: "run-gate-2" },
    });

    const rejected = await appendTeamGate(handle.db, "run-gate-2", {
      gate: "final",
      approved: false,
      reason: "cost model too optimistic",
    });

    expect(rejected?.status).toBe("halted");
    expect(rejected?.result.gates.at(-1)?.reason).toContain("optimistic");
  });

  it("returns null for an unknown run", async () => {
    await expect(
      appendTeamGate(handle.db, "missing-run", {
        gate: "final",
        approved: true,
        reason: "n/a",
      }),
    ).resolves.toBeNull();
    await expect(getTeamRunByRunId(handle.db, "missing-run")).resolves.toBeNull();
  });

  it("refuses to append a gate decided by a non-owner", async () => {
    await handle.db.insert(users).values([
      { id: "gate-owner", name: "Gate Owner", email: "gate-owner@example.com" },
      { id: "gate-intruder", name: "Gate Intruder", email: "gate-intruder@example.com" },
    ]);
    await createTeamRun(handle.db, {
      question: "owned run",
      userId: "gate-owner",
      result: { ...result, runId: "run-gate-owned-1" },
    });

    // The intruder's outcome is indistinguishable from an unknown run: null,
    // not a throw, so the HTTP layer can answer 404 instead of leaking that the
    // run exists and belongs to someone else.
    await expect(
      appendTeamGate(
        handle.db,
        "run-gate-owned-1",
        { gate: "final", approved: true, reason: "self-approval attempt" },
        { userId: "gate-intruder" },
      ),
    ).resolves.toBeNull();

    // The rejected attempt left no trace in the audit document.
    const untouched = await getTeamRunByRunId(handle.db, "run-gate-owned-1");
    expect(untouched?.result.gates).toHaveLength(0);
    expect(untouched?.status).toBe("halted");

    // The owner can still decide it.
    const approved = await appendTeamGate(
      handle.db,
      "run-gate-owned-1",
      { gate: "final", approved: true, reason: "owner reviewed" },
      { userId: "gate-owner" },
    );
    expect(approved?.result.gates).toHaveLength(1);
    expect(approved?.status).toBe("completed");
  });
});
