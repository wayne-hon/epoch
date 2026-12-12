import { createMockProvider, MOCK_MODEL } from "@epoch/agent";
import type { Auth } from "@epoch/auth";
import { createDatabase, type DatabaseHandle, getTeamRunByRunId, schema } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import type { AppDependencies } from "../../context";
import { TtlCache } from "../../lib/cache";
import type { AgentProviderRuntime } from "../provider";
import { AgentService } from "../service";
import type { TeamGates } from "./orchestrator";

/**
 * HTTP persistence contract for team runs.
 *
 * The orchestrator tests cover the pipeline; this file covers the round trip
 * through the API: a run must be stored (`team_runs`), addressable by its run
 * id, listed, and mutable only by appending human-gate decisions.
 */

const logger = pino({ level: "silent" });

const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};

const QUESTION = "Does a 20/50 SMA crossover predict positive next-day returns?";

let handle: DatabaseHandle;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  // Team runs carry an owner FK; the stub session users must exist as rows.
  await handle.db
    .insert(schema.users)
    .values([
      { id: "user-a", name: "User A", email: "user-a@example.com" },
      { id: "user-b", name: "User B", email: "user-b@example.com" },
    ])
    .onConflictDoNothing();
}, 120_000);

afterAll(async () => {
  await handle.close();
});

function mockProvider(): AgentProviderRuntime {
  return {
    kind: "mock",
    label: "Epoch Demo",
    model: MOCK_MODEL,
    streamFn: createMockProvider({ delayMs: 0 }),
    summarize: async () => "demo summary",
  };
}

function makeService(overrides: { team?: { gates?: Partial<TeamGates> } } = {}): AgentService {
  return new AgentService({
    db: handle.db,
    cache: new TtlCache(),
    logger,
    provider: mockProvider(),
    maxTurns: 2,
    autoCompact: false,
    team: overrides.team,
  });
}

function makeApp(overrides: { auth?: Auth | null; agent?: AgentService | null }) {
  const deps: AppDependencies = {
    db: handle.db,
    cache: new TtlCache(),
    auth: overrides.auth ?? null,
    agent: overrides.agent ?? null,
    config: CONFIG,
    logger,
  };
  return createApp(deps);
}

/** Minimal Better Auth stand-in: only `api.getSession` is exercised over HTTP. */
function stubAuth(resolveUserId: (cookie: string | null) => string | null): Auth {
  return {
    handler: async () => new Response("not found", { status: 404 }),
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const userId = resolveUserId(headers.get("cookie"));
        if (!userId) return null;
        // P4 session contract: the stub users are approvers so the human-gate
        // endpoint (which requires `approver`+) stays exercisable.
        return {
          user: { id: userId, name: userId, email: `${userId}@example.com`, role: "approver" },
        };
      },
    },
  } as unknown as Auth;
}

/** Signed-in app: `session=user-a` resolves to user-a, anything else is anonymous. */
function signedInApp(service: AgentService | null) {
  const auth = stubAuth((cookie) => (cookie === "session=user-a" ? "user-a" : null));
  return makeApp({ auth, agent: service });
}

const approveGates: TeamGates = {
  hypothesis: () => ({ approved: true, reason: "approved in test" }),
  final: () => ({ approved: true, reason: "approved in test" }),
};

const OWNER_COOKIE = "session=user-a";

function jsonHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return headers;
}

interface RunBody {
  run: {
    runId: string;
    status: string;
    verdict: string;
    stage: string;
    gates: Array<{ gate: string; approved: boolean; reason: string }>;
  };
}

async function createRun(
  app: ReturnType<typeof makeApp>,
  cookie: string | undefined = OWNER_COOKIE,
): Promise<RunBody> {
  const response = await app.request("/api/v1/agent/team/runs", {
    method: "POST",
    headers: jsonHeaders(cookie),
    body: JSON.stringify({ question: QUESTION }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as RunBody;
}

describe("team run persistence", () => {
  it("stores a completed run and serves it by id and in the listing", async () => {
    const app = signedInApp(makeService({ team: { gates: approveGates } }));

    const body = await createRun(app);
    expect(body.run.runId).toBe(body.run.runId);
    expect(body.run.status).toBe("completed");

    // Stored: the same run is readable straight from the database.
    const stored = await getTeamRunByRunId(handle.db, body.run.runId);
    expect(stored).not.toBeNull();
    expect(stored?.question).toBe(QUESTION);
    expect(stored?.status).toBe("completed");
    expect(stored?.verdict).toBe("no_trade");
    expect(stored?.stage).toBe("aggregation");
    expect(stored?.result.runId).toBe(body.run.runId);
    expect(stored?.result.gates.map((gate) => gate.gate)).toEqual(["hypothesis", "final"]);
    // The demo runner denies its own evidence, so the fact-checker is recorded
    // as a minority opinion against the fail-closed `no_trade` verdict.
    expect(stored?.result.factCheck?.verified).toBe(false);
    expect(stored?.result.portfolio?.decision).toBe("park");
    expect(stored?.result.dissent).toEqual([
      {
        role: "factChecker",
        verdict: "reject",
        reason: expect.stringContaining("fact-checker could not verify"),
      },
    ]);

    // Addressable over HTTP, including the full audited result document.
    const detail = await app.request(`/api/v1/agent/team/runs/${body.run.runId}`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      run: RunBody["run"] & {
        id: string;
        hypothesisId: string | null;
        question: string;
        result: {
          runId: string;
          status: string;
          verdict: string;
          gates: unknown[];
          factCheck?: { verified: boolean } | null;
          dissent?: Array<{ role: string; verdict: string }>;
        };
      };
    };
    expect(detailBody.run.id).toBe(stored?.id);
    expect(detailBody.run.runId).toBe(body.run.runId);
    expect(detailBody.run.question).toBe(QUESTION);
    expect(detailBody.run.result.runId).toBe(body.run.runId);
    expect(detailBody.run.result.status).toBe("completed");
    expect(detailBody.run.result.gates).toHaveLength(2);
    // New `TeamRunResult` fields survive the jsonb round trip unchanged.
    expect(detailBody.run.result.factCheck?.verified).toBe(false);
    expect(detailBody.run.result.dissent).toEqual([
      expect.objectContaining({ role: "factChecker", verdict: "reject" }),
    ]);

    // Listed as a small summary: the heavy result document stays out of the list.
    const listed = await app.request("/api/v1/agent/team/runs?limit=10", {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as {
      runs: Array<{ runId: string; status: string; result?: unknown }>;
    };
    expect(listBody.runs.map((run) => run.runId)).toContain(body.run.runId);
    const listedRun = listBody.runs.find((run) => run.runId === body.run.runId);
    expect(listedRun?.status).toBe("completed");
    expect(listedRun).not.toHaveProperty("result");
  });

  it("requires a session for every team-run endpoint when auth is configured", async () => {
    const app = signedInApp(makeService({ team: { gates: approveGates } }));

    const endpoints: Array<[string, RequestInit]> = [
      [
        "/api/v1/agent/team/runs",
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ question: QUESTION }),
        },
      ],
      ["/api/v1/agent/team/runs", { method: "GET", headers: jsonHeaders() }],
      ["/api/v1/agent/team/runs/team-missing", { method: "GET", headers: jsonHeaders() }],
      [
        "/api/v1/agent/team/runs/team-missing/gate",
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ gate: "final", approved: true, reason: "no session" }),
        },
      ],
    ];

    for (const [path, init] of endpoints) {
      const response = await app.request(path, init);
      expect(response.status, `${init.method} ${path}`).toBe(401);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        "UNAUTHORIZED",
      );
    }
  });

  it("appends a gate decision and resumes a halted run on final approval", async () => {
    // No injected gates: the default callback denies, so the run halts at the
    // first human gate and is stored as `halted`.
    const app = signedInApp(makeService());
    const body = await createRun(app);
    expect(body.run.status).toBe("halted");
    expect(body.run.stage).toBe("hypothesis_gate");

    const before = await getTeamRunByRunId(handle.db, body.run.runId);
    expect(before?.result.gates).toHaveLength(1);
    expect(before?.result.gates[0]?.approved).toBe(false);

    const gated = await app.request(`/api/v1/agent/team/runs/${body.run.runId}/gate`, {
      method: "POST",
      headers: jsonHeaders(OWNER_COOKIE),
      body: JSON.stringify({
        gate: "final",
        approved: true,
        reason: "evidence reviewed and accepted",
      }),
    });
    expect(gated.status).toBe(200);
    const gatedBody = (await gated.json()) as {
      run: {
        status: string;
        result: {
          status: string;
          gates: Array<{ gate: string; approved: boolean; reason: string }>;
        };
      };
    };
    expect(gatedBody.run.status).toBe("completed");
    expect(gatedBody.run.result.status).toBe("completed");
    expect(gatedBody.run.result.gates).toHaveLength(2);
    expect(gatedBody.run.result.gates.at(-1)).toEqual({
      gate: "final",
      approved: true,
      reason: "evidence reviewed and accepted",
    });

    // The append is durable, not just the response.
    const stored = await getTeamRunByRunId(handle.db, body.run.runId);
    expect(stored?.status).toBe("completed");
    expect(stored?.result.status).toBe("completed");
    expect(stored?.result.gates).toHaveLength(2);
  });

  it("keeps a halted run halted when the final gate rejects", async () => {
    const app = signedInApp(makeService());
    const body = await createRun(app);

    const gated = await app.request(`/api/v1/agent/team/runs/${body.run.runId}/gate`, {
      method: "POST",
      headers: jsonHeaders(OWNER_COOKIE),
      body: JSON.stringify({ gate: "final", approved: false, reason: "cost model too optimistic" }),
    });
    expect(gated.status).toBe(200);
    const gatedBody = (await gated.json()) as {
      run: { status: string; result: { gates: Array<{ approved: boolean; reason: string }> } };
    };
    expect(gatedBody.run.status).toBe("halted");
    expect(gatedBody.run.result.gates.at(-1)).toEqual({
      gate: "final",
      approved: false,
      reason: "cost model too optimistic",
    });

    const stored = await getTeamRunByRunId(handle.db, body.run.runId);
    expect(stored?.status).toBe("halted");
    expect(stored?.result.gates).toHaveLength(2);
  });

  it("returns 404 for an unknown run id", async () => {
    const app = signedInApp(makeService({ team: { gates: approveGates } }));

    const detail = await app.request("/api/v1/agent/team/runs/team-does-not-exist", {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(detail.status).toBe(404);
    expect(((await detail.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");

    const gate = await app.request("/api/v1/agent/team/runs/team-does-not-exist/gate", {
      method: "POST",
      headers: jsonHeaders(OWNER_COOKIE),
      body: JSON.stringify({ gate: "hypothesis", approved: true, reason: "nothing to gate" }),
    });
    expect(gate.status).toBe(404);
    expect(((await gate.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
    await expect(getTeamRunByRunId(handle.db, "team-does-not-exist")).resolves.toBeNull();
  });

  it("validates the list limit and the gate body", async () => {
    const app = signedInApp(makeService({ team: { gates: approveGates } }));

    for (const query of ["limit=0", "limit=101", "limit=abc"]) {
      const response = await app.request(`/api/v1/agent/team/runs?${query}`, {
        headers: { cookie: OWNER_COOKIE },
      });
      expect(response.status, query).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        "VALIDATION_ERROR",
      );
    }

    const badGate = await app.request("/api/v1/agent/team/runs/team-any/gate", {
      method: "POST",
      headers: jsonHeaders(OWNER_COOKIE),
      body: JSON.stringify({ gate: "code", approved: true, reason: "not a team gate" }),
    });
    expect(badGate.status).toBe(400);

    const missingReason = await app.request("/api/v1/agent/team/runs/team-any/gate", {
      method: "POST",
      headers: jsonHeaders(OWNER_COOKIE),
      body: JSON.stringify({ gate: "hypothesis", approved: true }),
    });
    expect(missingReason.status).toBe(400);
  });
});
