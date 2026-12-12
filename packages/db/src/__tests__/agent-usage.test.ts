import type { TeamRunResult } from "@epoch/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { createAgentSession } from "../repositories/agent";
import {
  appendUsageEvent,
  listUsageBySession,
  listUsageEvents,
  sumUsage,
} from "../repositories/agent-usage";
import { createTeamRun } from "../repositories/team";
import { type AgentUsageRole, agentUsageEvents } from "../schema/agent_usage";
import { users } from "../schema/auth";

/**
 * Role-attributed usage ledger tests.
 *
 * These prove the storage contract the usage API is built on: append-only rows,
 * provider-reported vs estimated tokens kept apart, role grouping, the optional
 * scopes (session / run / owner / time window) and the per-session listing. A
 * fresh in-memory database is migrated in `beforeAll`, so every query runs
 * against the real generated DDL, not a mock.
 */

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function teamResult(runId: string): TeamRunResult {
  return {
    runId,
    status: "failed",
    verdict: "no_trade",
    reason: "Nothing was executed in this fixture. No trade (不交易).",
    stage: "proposer",
    hypothesis: null,
    strategy: null,
    findings: [],
    replication: null,
    factCheck: null,
    portfolio: null,
    dissent: [],
    gates: [],
    roleCalls: 0,
  };
}

describe("agent usage events", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
    await db.insert(users).values([
      { id: "usage-owner-a", name: "Owner A", email: "usage-a@example.com" },
      { id: "usage-owner-b", name: "Owner B", email: "usage-b@example.com" },
      { id: "usage-scope-a", name: "Scope A", email: "usage-scope-a@example.com" },
      { id: "usage-scope-b", name: "Scope B", email: "usage-scope-b@example.com" },
    ]);
  }, 60_000);

  async function sessionFor(userId: string | null, title = "Usage test") {
    return createAgentSession(db, { userId, title, model: "role-model", provider: "provider" });
  }

  it("appends one attributable event and round-trips it", async () => {
    const session = await sessionFor("usage-owner-a");
    const event = await appendUsageEvent(db, {
      sessionId: session.id,
      role: "assistant",
      model: "deep-model",
      tokens: 12,
    });

    expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.sessionId).toBe(session.id);
    expect(event.runId).toBeNull();
    expect(event.role).toBe("assistant");
    expect(event.model).toBe("deep-model");
    expect(event.tokens).toBe(12);
    expect(event.estimated).toBe(false);
    expect(event.task).toBeNull();
    expect(event.createdAt).toMatch(ISO);
  });

  it("records a team role call without a session, with its model and task", async () => {
    const event = await appendUsageEvent(db, {
      runId: "run-record-1",
      role: "portfolioManager",
      model: "deep-tier-model",
      tokens: 77,
      estimated: true,
      task: "critique",
    });

    expect(event.sessionId).toBeNull();
    expect(event.runId).toBe("run-record-1");
    expect(event.role).toBe("portfolioManager");
    expect(event.task).toBe("critique");
    expect(event.estimated).toBe(true);
  });

  it("rejects negative tokens and an event claimed by both a session and a run", async () => {
    await expect(
      appendUsageEvent(db, { role: "assistant", model: "m", tokens: -1 }),
    ).rejects.toBeInstanceOf(RangeError);

    await expect(
      appendUsageEvent(db, {
        sessionId: "a-session",
        runId: "a-run",
        role: "assistant",
        model: "m",
        tokens: 1,
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("enforces the token and role CHECK constraints in SQLite", async () => {
    await expect(
      db.insert(agentUsageEvents).values({
        role: "assistant",
        model: "m",
        tokens: -5,
      }),
    ).rejects.toThrow();

    await expect(
      db.insert(agentUsageEvents).values({
        // Deliberately outside the union: the CHECK must reject it even if a
        // caller bypasses the repository's TypeScript types.
        role: "hacker" as unknown as AgentUsageRole,
        model: "m",
        tokens: 1,
      }),
    ).rejects.toThrow();
  });

  it("aggregates measured and estimated tokens by role", async () => {
    const session = await sessionFor("usage-owner-a");
    const runId = "run-sum-1";

    await appendUsageEvent(db, {
      sessionId: session.id,
      role: "assistant",
      model: "m",
      tokens: 100,
    });
    await appendUsageEvent(db, {
      sessionId: session.id,
      role: "assistant",
      model: "m",
      tokens: 40,
      estimated: true,
    });
    await appendUsageEvent(db, {
      runId,
      role: "proposer",
      model: "deep",
      tokens: 30,
      task: "reason",
    });
    await appendUsageEvent(db, {
      runId,
      role: "implementer",
      model: "deep",
      tokens: 20,
      estimated: true,
      task: "reason",
    });
    await appendUsageEvent(db, {
      runId,
      role: "critic",
      model: "deep",
      tokens: 10,
      task: "reason",
    });

    const bySession = await sumUsage(db, { sessionId: session.id });
    expect(bySession).toEqual({
      total: 140,
      real: 100,
      estimated: 40,
      byRole: {
        assistant: { tokens: 140, real: 100, estimated: 40, calls: 2 },
      },
    });

    const byRun = await sumUsage(db, { runId });
    expect(byRun.total).toBe(60);
    expect(byRun.real).toBe(40);
    expect(byRun.estimated).toBe(20);
    expect(byRun.byRole).toEqual({
      proposer: { tokens: 30, real: 30, estimated: 0, calls: 1 },
      implementer: { tokens: 20, real: 0, estimated: 20, calls: 1 },
      critic: { tokens: 10, real: 10, estimated: 0, calls: 1 },
    });
  });

  it("filters the aggregate by an inclusive time window", async () => {
    const session = await sessionFor("usage-owner-a");
    const day = (value: string) => new Date(value);

    await appendUsageEvent(db, {
      sessionId: session.id,
      role: "assistant",
      model: "m",
      tokens: 1,
      createdAt: day("2026-01-01T10:00:00.000Z"),
    });
    await appendUsageEvent(db, {
      sessionId: session.id,
      role: "assistant",
      model: "m",
      tokens: 2,
      createdAt: day("2026-01-02T10:00:00.000Z"),
    });
    await appendUsageEvent(db, {
      sessionId: session.id,
      role: "assistant",
      model: "m",
      tokens: 4,
      createdAt: day("2026-01-03T10:00:00.000Z"),
    });

    const onlyDayTwo = await sumUsage(db, {
      sessionId: session.id,
      from: day("2026-01-02T00:00:00.000Z"),
      to: day("2026-01-02T23:59:59.999Z"),
    });
    expect(onlyDayTwo.total).toBe(2);

    const fromDayTwo = await sumUsage(db, {
      sessionId: session.id,
      from: day("2026-01-02T00:00:00.000Z"),
    });
    expect(fromDayTwo.total).toBe(6);

    const untilDayOne = await sumUsage(db, {
      sessionId: session.id,
      to: day("2026-01-01T23:59:59.999Z"),
    });
    expect(untilDayOne.total).toBe(1);
  });

  it("scopes an owner's aggregate through their sessions and their team runs", async () => {
    // Dedicated owner ids: this aggregate must not see the sessions other tests
    // wrote for the shared "usage-owner-a" fixture user.
    const sessionA = await sessionFor("usage-scope-a");
    const sessionB = await sessionFor("usage-scope-b");

    await appendUsageEvent(db, {
      sessionId: sessionA.id,
      role: "assistant",
      model: "m",
      tokens: 10,
    });
    await appendUsageEvent(db, {
      sessionId: sessionB.id,
      role: "assistant",
      model: "m",
      tokens: 20,
    });

    const runA = `run-owner-a-${sessionA.id}`;
    const runB = `run-owner-b-${sessionB.id}`;
    await createTeamRun(db, {
      question: "owned run A",
      result: teamResult(runA),
      userId: "usage-scope-a",
    });
    await createTeamRun(db, {
      question: "owned run B",
      result: teamResult(runB),
      userId: "usage-scope-b",
    });
    await appendUsageEvent(db, {
      runId: runA,
      role: "proposer",
      model: "deep",
      tokens: 30,
      task: "reason",
    });
    await appendUsageEvent(db, {
      runId: runB,
      role: "proposer",
      model: "deep",
      tokens: 40,
      task: "reason",
    });
    // A run that was never persisted (or is owned by nobody) must not match.
    await appendUsageEvent(db, {
      runId: `unowned-${runA}`,
      role: "critic",
      model: "deep",
      tokens: 50,
      task: "reason",
    });

    const ownedByA = await sumUsage(db, { userId: "usage-scope-a" });
    expect(ownedByA.total).toBe(40);
    expect(ownedByA.byRole.assistant?.tokens).toBe(10);
    expect(ownedByA.byRole.proposer?.tokens).toBe(30);
    expect(ownedByA.byRole.critic).toBeUndefined();

    const ownedByB = await sumUsage(db, { userId: "usage-scope-b" });
    expect(ownedByB.total).toBe(60);
  });

  it("returns an empty aggregate and no events for an empty ledger", async () => {
    const empty = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      await expect(sumUsage(empty.db)).resolves.toEqual({
        total: 0,
        real: 0,
        estimated: 0,
        byRole: {},
      });
      await expect(listUsageEvents(empty.db)).resolves.toEqual([]);
      await expect(listUsageBySession(empty.db)).resolves.toEqual([]);
    } finally {
      await empty.close();
    }
  });

  it("lists recent events newest first, scoped and capped", async () => {
    const runId = "run-list-1";
    await appendUsageEvent(db, {
      runId,
      role: "proposer",
      model: "m",
      tokens: 1,
      createdAt: new Date("2026-02-01T00:00:00.000Z"),
    });
    await appendUsageEvent(db, {
      runId,
      role: "implementer",
      model: "m",
      tokens: 2,
      createdAt: new Date("2026-02-02T00:00:00.000Z"),
    });
    await appendUsageEvent(db, {
      runId,
      role: "critic",
      model: "m",
      tokens: 3,
      createdAt: new Date("2026-02-03T00:00:00.000Z"),
    });

    const events = await listUsageEvents(db, { runId });
    expect(events.map((event) => event.role)).toEqual(["critic", "implementer", "proposer"]);
    expect(events.map((event) => event.createdAt)).toEqual([
      "2026-02-03T00:00:00.000Z",
      "2026-02-02T00:00:00.000Z",
      "2026-02-01T00:00:00.000Z",
    ]);

    const capped = await listUsageEvents(db, { runId, limit: 2 });
    expect(capped.map((event) => event.role)).toEqual(["critic", "implementer"]);
  });

  it("lists per-session totals newest activity first, excluding team events", async () => {
    const isolated = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    try {
      const older = await createAgentSession(isolated.db, {
        userId: null,
        title: "Older session",
        model: "m",
        provider: "p",
      });
      const newer = await createAgentSession(isolated.db, {
        userId: null,
        title: "Newer session",
        model: "m",
        provider: "p",
      });

      await appendUsageEvent(isolated.db, {
        sessionId: older.id,
        role: "assistant",
        model: "m",
        tokens: 10,
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      });
      await appendUsageEvent(isolated.db, {
        sessionId: older.id,
        role: "assistant",
        model: "m",
        tokens: 5,
        estimated: true,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      });
      await appendUsageEvent(isolated.db, {
        sessionId: newer.id,
        role: "assistant",
        model: "m",
        tokens: 7,
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      });
      // A team event must not appear in the per-session listing.
      await appendUsageEvent(isolated.db, {
        runId: "run-list-session-1",
        role: "critic",
        model: "m",
        tokens: 99,
      });

      const sessions = await listUsageBySession(isolated.db);
      expect(sessions).toHaveLength(2);
      expect(sessions[0]).toMatchObject({
        sessionId: newer.id,
        title: "Newer session",
        tokens: 7,
        real: 7,
        estimated: 0,
        calls: 1,
      });
      expect(sessions[1]).toMatchObject({
        sessionId: older.id,
        title: "Older session",
        tokens: 15,
        real: 10,
        estimated: 5,
        calls: 2,
      });
      expect(sessions[1]?.lastAt).toBe("2026-03-02T00:00:00.000Z");

      const capped = await listUsageBySession(isolated.db, 1);
      expect(capped.map((entry) => entry.sessionId)).toEqual([newer.id]);
    } finally {
      await isolated.close();
    }
  });

  afterAll(async () => {
    await handle.close();
  });
});
