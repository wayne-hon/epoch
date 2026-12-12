import { randomBytes } from "node:crypto";
import { type Auth, createAuth } from "@epoch/auth";
import type { TeamRunResult } from "@epoch/core";
import { createDatabase, createTeamRun, type DatabaseHandle, listAudit, schema } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { ROLE_RANK, roleAtLeast } from "../middleware/roles";

/**
 * P4 role-gating contract at the HTTP boundary.
 *
 * The matrix under test (`docs/subsystems/roles.md`):
 *
 * | operation                          | viewer | researcher | approver | executor |
 * | ---------------------------------- | ------ | ---------- | -------- | -------- |
 * | research writes (hypotheses/…)      | 403    | 201        | 201      | 201      |
 * | strategy transition / bury          | 403    | 403        | 201      | 201      |
 * | team run start                      | 403    | passes*    | passes*  | passes*  |
 * | team human gate                     | 403    | 403        | 200      | 200      |
 * | paper writes                        | 403    | 201        | 201      | 201      |
 * | reads                               | 200    | 200        | 200      | 200      |
 *
 * `passes*` means "gets past the role guard" - the run start needs a provider,
 * so a passing role yields the pre-existing `503 AGENT_DISABLED`, not a 2xx.
 *
 * The tests also pin the two design decisions that are easy to regress:
 * - denials are audited (`auth.role_denied` with `required`/`actual`) and leave
 *   no evidence behind;
 * - authorization runs *before* the KILL SWITCH check, so a `viewer` gets 403
 *   while a frozen platform only turns the (authorized) `researcher` away with 423.
 */

const logger = pino({ level: "silent" });

const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};

const JSON_HEADERS = { "content-type": "application/json" };

const ROLE_IDS = {
  viewer: "role-viewer",
  researcher: "role-researcher",
  approver: "role-approver",
  executor: "role-executor",
} as const;
type TestRole = keyof typeof ROLE_IDS;

/** Cookie that resolves to a given seeded role through {@link roleAuth}. */
function as(role: TestRole): string {
  return `session=${ROLE_IDS[role]}`;
}

function post(cookie: string | null, body?: unknown) {
  return {
    method: "POST" as const,
    headers: cookie ? { ...JSON_HEADERS, cookie } : JSON_HEADERS,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

/** Stub Better Auth: each cookie resolves to a seeded user carrying its role. */
function roleAuth(): Auth {
  const byId = new Map<string, TestRole>(
    Object.entries(ROLE_IDS).map(([role, id]) => [id, role as TestRole]),
  );
  return {
    handler: async () => new Response("not found", { status: 404 }),
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const cookie = headers.get("cookie") ?? "";
        const match = /^session=(.+)$/.exec(cookie);
        if (!match) return null;
        // A fifth, unseeded cookie simulates a hand-edited row with a role that
        // is not in the platform vocabulary: the guard must treat it as `viewer`.
        if (match[1] === "role-unknown") {
          return {
            user: {
              id: "role-unknown",
              name: "Unknown",
              email: "unknown@example.com",
              role: "admin",
            },
          };
        }
        const role = byId.get(match[1] ?? "");
        if (!role) return null;
        return {
          user: {
            id: ROLE_IDS[role],
            name: role,
            email: `${ROLE_IDS[role]}@example.com`,
            role,
          },
        };
      },
    },
  } as unknown as Auth;
}

/** Auth stub with no session: proves an unauthenticated write is a 401, not a 403. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

let handle: DatabaseHandle;
let anonymousApp: ReturnType<typeof createApp>;
let roleApp: ReturnType<typeof createApp>;
let noSessionApp: ReturnType<typeof createApp>;

const HYPOTHESIS_BODY = {
  title: "SMA crossover predicts next-day returns",
  economicClaim: "Short-term momentum survives transaction costs",
  dependentVariable: "next_day_return",
  predictors: ["sma_20_over_50"],
  sampleFrom: "2020-01-01",
  sampleTo: "2024-12-31",
  nullHypothesis: "SMA crossover has no predictive power",
  economicStory: "Slow information diffusion creates short-term momentum",
};

const HALTED_RESULT: TeamRunResult = {
  runId: "unused",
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

const APPROVER_RUN = "run-owned-by-approver";
const EXECUTOR_RUN = "run-owned-by-executor";

const transitionBody = (to = "draft") => ({ to, reason: "role-matrix test" });

async function hypothesesCount(app: ReturnType<typeof createApp>): Promise<number> {
  const response = await app.request("/api/v1/research/hypotheses?limit=100");
  expect(response.status).toBe(200);
  const body = (await response.json()) as { hypotheses: unknown[] };
  return body.hypotheses.length;
}

function createTestApp(auth: Auth | null) {
  return createApp({ db: handle.db, cache: new TtlCache(), auth, config: CONFIG, logger });
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await handle.db.insert(schema.users).values(
    Object.entries(ROLE_IDS).map(([role, id]) => ({
      id,
      name: id,
      email: `${id}@example.com`,
      role: role as TestRole,
    })),
  );
  // Two halted runs so both approver and executor can approve a run they own.
  await createTeamRun(handle.db, {
    question: "approver-owned run",
    userId: ROLE_IDS.approver,
    result: { ...HALTED_RESULT, runId: APPROVER_RUN },
  });
  await createTeamRun(handle.db, {
    question: "executor-owned run",
    userId: ROLE_IDS.executor,
    result: { ...HALTED_RESULT, runId: EXECUTOR_RUN },
  });

  anonymousApp = createTestApp(null);
  roleApp = createTestApp(roleAuth());
  noSessionApp = createTestApp(noSessionAuth);
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("role hierarchy", () => {
  it("orders viewer < researcher < approver < executor", () => {
    expect(ROLE_RANK).toEqual({ viewer: 0, researcher: 1, approver: 2, executor: 3 });
    expect(roleAtLeast("viewer", "viewer")).toBe(true);
    expect(roleAtLeast("researcher", "approver")).toBe(false);
    expect(roleAtLeast("approver", "approver")).toBe(true);
    expect(roleAtLeast("executor", "researcher")).toBe(true);
    expect(roleAtLeast("executor", "executor")).toBe(true);
  });
});

describe("research writes require researcher+", () => {
  it("403s a viewer and names the required and actual role", async () => {
    const response = await roleApp.request(
      "/api/v1/research/hypotheses",
      post(as("viewer"), HYPOTHESIS_BODY),
    );
    expect(response.status).toBe(403);
    const body = (await response.json()) as {
      error: { code: string; details: { required: string; actual: string } };
    };
    expect(body.error.code).toBe("FORBIDDEN_ROLE");
    expect(body.error.details).toEqual({ required: "researcher", actual: "viewer" });
  });

  it("leaves no hypothesis behind when the viewer is refused", async () => {
    const before = await hypothesesCount(roleApp);
    await roleApp.request("/api/v1/research/hypotheses", post(as("viewer"), HYPOTHESIS_BODY));
    expect(await hypothesesCount(roleApp)).toBe(before);
  });

  it("lets researcher, approver and executor author records", async () => {
    for (const role of ["researcher", "approver", "executor"] as const) {
      const response = await roleApp.request(
        "/api/v1/research/hypotheses",
        post(as(role), { ...HYPOTHESIS_BODY, title: `${role} hypothesis` }),
      );
      expect(response.status).toBe(201);
    }
  });

  it("keeps stateless validation open (compute, not a write) for a viewer", async () => {
    // Middleware runs before body validation: a role check would be a 403 here,
    // an open stateless endpoint answers 400 for the empty body instead.
    const response = await roleApp.request("/api/v1/research/validate", post(as("viewer"), {}));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "VALIDATION_ERROR",
    );
  });

  it("401s an unauthenticated write when auth is configured", async () => {
    const response = await noSessionApp.request(
      "/api/v1/research/hypotheses",
      post(null, HYPOTHESIS_BODY),
    );
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    );
  });

  it("allows anonymous writes on an auth: null boot", async () => {
    const response = await anonymousApp.request(
      "/api/v1/research/hypotheses",
      post(null, { ...HYPOTHESIS_BODY, title: "anonymous hypothesis" }),
    );
    expect(response.status).toBe(201);
  });
});

describe("strategy lifecycle requires approver+", () => {
  it("403s viewer and researcher with the approver requirement", async () => {
    for (const role of ["viewer", "researcher"] as const) {
      const response = await roleApp.request(
        `/api/v1/research/strategies/sma-${role}/transition`,
        post(as(role), transitionBody()),
      );
      expect(response.status).toBe(403);
      const body = (await response.json()) as {
        error: { code: string; details: { required: string; actual: string } };
      };
      expect(body.error.code).toBe("FORBIDDEN_ROLE");
      expect(body.error.details).toEqual({ required: "approver", actual: role });
    }
  });

  it("lets approver and executor move a strategy", async () => {
    for (const role of ["approver", "executor"] as const) {
      const response = await roleApp.request(
        `/api/v1/research/strategies/sma-${role}/transition`,
        post(as(role), transitionBody()),
      );
      expect(response.status).toBe(201);
    }
  });

  it("denies before looking the strategy up (no existence leak)", async () => {
    // The strategy never existed; a 404 would tell a researcher the id space is
    // being probed. The role guard answers first.
    const response = await roleApp.request(
      "/api/v1/research/strategies/never-existed/transition",
      post(as("researcher"), transitionBody()),
    );
    expect(response.status).toBe(403);
  });

  it("guards bury as well, and an approver can record a post-mortem", async () => {
    const denied = await roleApp.request(
      "/api/v1/research/strategies/sma-bury/bury",
      post(as("researcher"), { reasonCode: "cost", evidence: "role test" }),
    );
    expect(denied.status).toBe(403);

    await roleApp.request(
      "/api/v1/research/strategies/sma-bury/transition",
      post(as("approver"), transitionBody()),
    );
    const allowed = await roleApp.request(
      "/api/v1/research/strategies/sma-bury/bury",
      post(as("approver"), { reasonCode: "cost", evidence: "role test" }),
    );
    expect(allowed.status).toBe(201);
  });

  it("401s an unauthenticated lifecycle write but lets an auth: null boot through", async () => {
    const denied = await noSessionApp.request(
      "/api/v1/research/strategies/sma-nosession/transition",
      post(null, transitionBody()),
    );
    expect(denied.status).toBe(401);

    const allowed = await anonymousApp.request(
      "/api/v1/research/strategies/sma-anonymous/transition",
      post(null, transitionBody()),
    );
    expect(allowed.status).toBe(201);
  });
});

describe("team human gate requires approver+", () => {
  it("403s viewer and researcher even for a run they own", async () => {
    for (const role of ["viewer", "researcher"] as const) {
      const response = await roleApp.request(
        `/api/v1/agent/team/runs/${APPROVER_RUN}/gate`,
        post(as(role), { gate: "final", approved: true, reason: "self approval" }),
      );
      expect(response.status).toBe(403);
      const body = (await response.json()) as {
        error: { code: string; details: { required: string; actual: string } };
      };
      expect(body.error.code).toBe("FORBIDDEN_ROLE");
      expect(body.error.details).toEqual({ required: "approver", actual: role });
    }
  });

  it("403s before the run lookup, so ids stay unprobeable", async () => {
    const response = await roleApp.request(
      "/api/v1/agent/team/runs/does-not-exist/gate",
      post(as("researcher"), { gate: "final", approved: true, reason: "x" }),
    );
    expect(response.status).toBe(403);
  });

  it("lets approver and executor append a decision to a run they own", async () => {
    const approved = await roleApp.request(
      `/api/v1/agent/team/runs/${APPROVER_RUN}/gate`,
      post(as("approver"), { gate: "final", approved: true, reason: "reviewed" }),
    );
    expect(approved.status).toBe(200);

    const executed = await roleApp.request(
      `/api/v1/agent/team/runs/${EXECUTOR_RUN}/gate`,
      post(as("executor"), { gate: "final", approved: true, reason: "reviewed" }),
    );
    expect(executed.status).toBe(200);
  });

  it("401s an unauthenticated gate and allows it on an auth: null boot", async () => {
    const denied = await noSessionApp.request(
      `/api/v1/agent/team/runs/${APPROVER_RUN}/gate`,
      post(null, { gate: "final", approved: true, reason: "x" }),
    );
    expect(denied.status).toBe(401);

    const allowed = await anonymousApp.request(
      `/api/v1/agent/team/runs/${APPROVER_RUN}/gate`,
      post(null, { gate: "final", approved: true, reason: "trusted local boot" }),
    );
    expect(allowed.status).toBe(200);
  });
});

describe("team run start requires researcher+", () => {
  const body = { question: "Does the adversarial team need a role?" };

  it("403s a viewer before any provider is required", async () => {
    // `agent: null` would be a 503 if the role guard did not run first.
    const response = await roleApp.request("/api/v1/agent/team/runs", post(as("viewer"), body));
    expect(response.status).toBe(403);
    expect(
      ((await response.json()) as { error: { details: { required: string } } }).error.details,
    ).toMatchObject({ required: "researcher" });
  });

  it("lets a researcher through to the existing provider check (503)", async () => {
    const response = await roleApp.request("/api/v1/agent/team/runs", post(as("researcher"), body));
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "AGENT_DISABLED",
    );
  });

  it("401s an unauthenticated start", async () => {
    const response = await noSessionApp.request("/api/v1/agent/team/runs", post(null, body));
    expect(response.status).toBe(401);
  });
});

describe("paper writes require researcher+", () => {
  const account = (role: string) => ({
    strategyId: `sma-${role}`,
    name: `${role} book`,
    initialCapital: 1_000_000,
  });

  it("403s a viewer and lets researcher, approver and executor open a book", async () => {
    const denied = await roleApp.request(
      "/api/v1/paper/accounts",
      post(as("viewer"), account("v")),
    );
    expect(denied.status).toBe(403);
    const details = ((await denied.json()) as { error: { details: { required: string } } }).error
      .details;
    expect(details).toMatchObject({ required: "researcher" });

    for (const role of ["researcher", "approver", "executor"] as const) {
      const response = await roleApp.request(
        "/api/v1/paper/accounts",
        post(as(role), account(role)),
      );
      expect(response.status).toBe(201);
    }
  });

  it("keeps reads public (evidence, not secrets) for a viewer", async () => {
    const created = await anonymousApp.request(
      "/api/v1/paper/accounts",
      post(null, account("public-read")),
    );
    expect(created.status).toBe(201);
    const { account: book } = (await created.json()) as { account: { id: string } };

    const read = await roleApp.request(`/api/v1/paper/accounts/${book.id}`, {
      headers: { cookie: as("viewer") },
    });
    expect(read.status).toBe(200);
  });

  it("checks the role before the KILL SWITCH: viewer 403, frozen researcher 423", async () => {
    const created = await roleApp.request(
      "/api/v1/paper/accounts",
      post(as("researcher"), account("frozen")),
    );
    expect(created.status).toBe(201);
    const { account: book } = (await created.json()) as { account: { id: string } };
    const navBody = { date: "2026-01-02", nav: 1_000_000 };
    const navPath = `/api/v1/paper/accounts/${book.id}/nav`;

    // An approver may freeze the platform (the risk surface is session-gated but
    // not role-gated); a researcher may not thaw it either - only an operator can.
    const frozen = await roleApp.request(
      "/api/v1/risk/kill",
      post(as("approver"), { reason: "role-order test" }),
    );
    expect(frozen.status).toBe(200);

    try {
      const viewer = await roleApp.request(navPath, post(as("viewer"), navBody));
      expect(viewer.status).toBe(403);
      expect(((await viewer.json()) as { error: { code: string } }).error.code).toBe(
        "FORBIDDEN_ROLE",
      );

      const researcher = await roleApp.request(navPath, post(as("researcher"), navBody));
      expect(researcher.status).toBe(423);
      expect(((await researcher.json()) as { error: { code: string } }).error.code).toBe(
        "KILL_SWITCH_ACTIVE",
      );
    } finally {
      const reset = await roleApp.request(
        "/api/v1/risk/reset",
        post(as("approver"), { reason: "role-order test done" }),
      );
      expect(reset.status).toBe(200);
    }
  });
});

describe("denials are audited and fail closed", () => {
  it("records auth.role_denied with required/actual for a research denial", async () => {
    const response = await roleApp.request(
      "/api/v1/research/hypotheses",
      post(as("viewer"), { ...HYPOTHESIS_BODY, title: "audited denial" }),
    );
    expect(response.status).toBe(403);

    const entries = await listAudit(handle.db, { action: "auth.role_denied", limit: 50 });
    const entry = entries.find(
      (candidate) => candidate.payload?.path === "/api/v1/research/hypotheses",
    );
    expect(entry).toBeDefined();
    expect(entry?.actorId).toBe(ROLE_IDS.viewer);
    expect(entry?.entity).toBe("research");
    expect(entry?.payload).toMatchObject({
      required: "researcher",
      actual: "viewer",
      operation: "POST /api/v1/research/hypotheses",
    });
  });

  it("records the approver requirement for a strategy denial", async () => {
    await roleApp.request(
      "/api/v1/research/strategies/sma-audit/transition",
      post(as("researcher"), transitionBody()),
    );
    const entries = await listAudit(handle.db, { action: "auth.role_denied", limit: 100 });
    const entry = entries.find((candidate) => candidate.entity === "strategy");
    expect(entry?.payload).toMatchObject({ required: "approver", actual: "researcher" });
  });

  it("treats an unknown role as viewer (least privilege)", async () => {
    const response = await roleApp.request(
      "/api/v1/research/hypotheses",
      post("session=role-unknown", { ...HYPOTHESIS_BODY, title: "unknown role" }),
    );
    expect(response.status).toBe(403);
    const details = ((await response.json()) as { error: { details: unknown } }).error.details;
    expect(details).toMatchObject({ required: "researcher", actual: "viewer" });
  });
});

describe("Better Auth session wiring", () => {
  it("returns the database role on a real session (not just the test stub)", async () => {
    // The whole feature silently fails closed (everyone becomes `viewer`) if the
    // `additionalFields.role` wiring is dropped: Better Auth filters undeclared
    // fields out of `getSession()`. This drives the real provider end to end.
    const auth = createAuth({
      db: handle.db,
      secret: randomBytes(32).toString("hex"),
      baseUrl: "http://localhost:4000",
      trustedOrigins: ["http://localhost:3000"],
    });
    const signUp = await auth.api.signUpEmail({
      body: { name: "Session Wiring", email: "wiring@example.com", password: "password-123" },
      returnHeaders: true,
    });
    const cookie = signUp.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).not.toBe("");

    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user).toMatchObject({ email: "wiring@example.com", role: "researcher" });
  });
});
