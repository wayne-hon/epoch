import type { Auth } from "@epoch/auth";
import { createDatabase, type DatabaseHandle, listAudit } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";

/**
 * HTTP tests for the risk runtime: global KILL SWITCH + pure pre-trade check.
 *
 * They drive the real app against a migrated in-memory SQLite database, so the
 * route wiring, zod validation, `system_flags` persistence, audit entries and
 * the circuit-breaker reuse are proven together. The important behaviours are:
 *
 * - an unfrozen request behaves exactly as before (that is why the guard lives in
 *   the paper middleware, not in the services);
 * - freezing requires a non-empty reason, records a named actor and is idempotent;
 * - the four paper write endpoints answer 423 `KILL_SWITCH_ACTIVE` while frozen
 *   and write **nothing** (no NAV row, no fill, no snapshot, no gate record), with
 *   one `risk.blocked` audit row per refusal, while reads and `/risk/check` work;
 * - resetting requires a reason and restores writes immediately.
 */

const logger = pino({ level: "silent" });
const JSON_HEADERS = { "content-type": "application/json" };
const post = (body?: unknown) => ({
  method: "POST" as const,
  headers: JSON_HEADERS,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const postAs = (cookie: string, body: unknown) => ({
  method: "POST" as const,
  headers: { ...JSON_HEADERS, cookie },
  body: JSON.stringify(body),
});

/** Auth stub with no session: proves the risk surface is gated when auth exists. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

/** Auth stub with a session: proves the operator id is attributed in audit/flag. */
const OPERATOR_ID = "operator-42";
const sessionAuth = {
  api: {
    getSession: async () => ({
      // Roles are part of the P4 session contract; the operator is an approver
      // (the risk surface itself is not role-gated, but the stub stays realistic).
      user: {
        id: OPERATOR_ID,
        name: "Operator",
        email: "operator@example.com",
        role: "approver",
      },
      session: { id: "session-1", userId: OPERATOR_ID },
    }),
  },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

const JAN_2 = "2026-01-02";

interface KillSwitchBody {
  frozen: boolean;
  reason: string | null;
  since: string | null;
  actorId: string | null;
}
interface RiskStatusBody {
  killSwitch: KillSwitchBody;
  limits: {
    maxSingleNameWeight: number;
    maxSectorWeight: number;
    maxNetExposure: number;
    tolerance: number;
  };
  checkedAt: string;
}
interface MutationBody {
  killSwitch: KillSwitchBody;
  changed: boolean;
}
interface AccountBody {
  account: { id: string; strategyId: string; name: string };
}
interface DetailBody {
  nav: Array<{ date: string }>;
  fills: Array<{ symbol: string }>;
  gateRecords: { paper: unknown | null; smallCapital: unknown | null };
}
interface CheckBody {
  ok: boolean;
  violations: Array<{ code: string; message: string; symbol?: string; sector?: string }>;
  actions: string[];
  halted: boolean;
}
interface ErrorBody {
  error: { code: string; message: string };
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let anonymousApp: ReturnType<typeof createApp>;
let operatorApp: ReturnType<typeof createApp>;
let accountId: string;
let frozenSince: string;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const config = {
    version: "test",
    apiUrl: "http://localhost:4000",
    webOrigin: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  };
  app = createApp({ db: handle.db, cache: new TtlCache(), auth: null, config, logger });
  anonymousApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: noSessionAuth,
    config,
    logger,
  });
  operatorApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: sessionAuth,
    config,
    logger,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

async function riskStatus(request: "app" | "operator" = "app"): Promise<RiskStatusBody> {
  const response =
    request === "operator"
      ? await operatorApp.request("/api/v1/risk", { headers: { cookie: "session=test" } })
      : await app.request("/api/v1/risk");
  expect(response.status).toBe(200);
  return (await response.json()) as RiskStatusBody;
}

describe("GET /api/v1/risk", () => {
  it("reports an armed switch and the default hard limits", async () => {
    const body = await riskStatus();
    expect(body.killSwitch).toEqual({
      frozen: false,
      reason: null,
      since: null,
      actorId: null,
    });
    // The limits are echoed from `@epoch/quant`; a client never hard-codes them.
    expect(body.limits).toEqual({
      maxSingleNameWeight: 0.05,
      maxSectorWeight: 0.15,
      maxNetExposure: 0.2,
      tolerance: 1e-9,
    });
    expect(body.checkedAt).toMatch(ISO);
  });

  it("requires a session for every risk endpoint when auth is configured", async () => {
    const get = await anonymousApp.request("/api/v1/risk");
    expect(get.status).toBe(401);
    expect(((await get.json()) as ErrorBody).error.code).toBe("UNAUTHORIZED");

    for (const [path, body] of [
      ["/api/v1/risk/kill", { reason: "x" }],
      ["/api/v1/risk/reset", { reason: "x" }],
      ["/api/v1/risk/check", { positions: [], nav: 1 }],
    ] as const) {
      const response = await anonymousApp.request(path, post(body));
      expect(response.status).toBe(401);
      expect(((await response.json()) as ErrorBody).error.code).toBe("UNAUTHORIZED");
    }
  });
});

describe("POST /api/v1/risk/kill", () => {
  it("rejects a missing or blank reason with 400", async () => {
    for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: 42 }]) {
      const response = await app.request("/api/v1/risk/kill", post(body));
      expect(response.status).toBe(400);
      expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("freezes with a reason and the named actor", async () => {
    const response = await app.request(
      "/api/v1/risk/kill",
      post({ reason: "manual drawdown review", actor: "alice" }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as MutationBody;
    expect(body.changed).toBe(true);
    expect(body.killSwitch.frozen).toBe(true);
    expect(body.killSwitch.reason).toBe("manual drawdown review");
    expect(body.killSwitch.actorId).toBe("alice");
    expect(body.killSwitch.since).toMatch(ISO);
    frozenSince = body.killSwitch.since as string;

    // The state is persisted, not request-scoped: a fresh read agrees.
    const status = await riskStatus();
    expect(status.killSwitch.frozen).toBe(true);
    expect(status.killSwitch.reason).toBe("manual drawdown review");
    expect(status.killSwitch.actorId).toBe("alice");
    expect(status.killSwitch.since).toBe(frozenSince);
  });

  it("is idempotent: a second freeze keeps the original instant and reason", async () => {
    const response = await app.request("/api/v1/risk/kill", post({ reason: "retry" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as MutationBody;
    expect(body.changed).toBe(false);
    expect(body.killSwitch.frozen).toBe(true);
    expect(body.killSwitch.since).toBe(frozenSince);
    expect(body.killSwitch.reason).toBe("manual drawdown review");
    expect(body.killSwitch.actorId).toBe("alice");
  });

  it("audits both kill calls, including the no-op one", async () => {
    const entries = await listAudit(handle.db, { action: "risk.kill" });
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.actorId === "system")).toBe(true);
    expect(entries.map((entry) => entry.payload?.changed)).toEqual([false, true]);
  });
});

describe("paper writes while frozen", () => {
  it("still allows account registration (not a book mutation)", async () => {
    const response = await app.request(
      "/api/v1/paper/accounts",
      post({ strategyId: "kill-switch-book", name: "Frozen book", initialCapital: 1_000_000 }),
    );
    expect(response.status).toBe(201);
    accountId = ((await response.json()) as AccountBody).account.id;
  });

  it("locks the four paper write endpoints with 423 KILL_SWITCH_ACTIVE", async () => {
    const requests: Array<[string, unknown]> = [
      [`/api/v1/paper/accounts/${accountId}/nav`, { date: JAN_2, nav: 1_000_000 }],
      [
        `/api/v1/paper/accounts/${accountId}/fills`,
        { date: JAN_2, symbol: "600519.SH", side: "buy", qty: 100, price: 10 },
      ],
      [`/api/v1/paper/accounts/${accountId}/derive-portfolio`, { asOf: JAN_2 }],
      [`/api/v1/paper/accounts/${accountId}/apply-gate`, {}],
    ];

    for (const [path, body] of requests) {
      const response = await app.request(path, post(body));
      expect(response.status).toBe(423);
      const parsed = (await response.json()) as ErrorBody;
      expect(parsed.error.code).toBe("KILL_SWITCH_ACTIVE");
      expect(parsed.error.message).toContain("manual drawdown review");
    }
  });

  it("wrote nothing: the account has no NAV, no fills and no gate verdict", async () => {
    const response = await app.request(`/api/v1/paper/accounts/${accountId}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as DetailBody;
    expect(body.nav).toEqual([]);
    expect(body.fills).toEqual([]);
    expect(body.gateRecords.paper).toBeNull();
    expect(body.gateRecords.smallCapital).toBeNull();
  });

  it("keeps reads and the pure check available while frozen", async () => {
    const detail = await app.request(`/api/v1/paper/accounts/${accountId}`);
    expect(detail.status).toBe(200);
    await expect(riskStatus()).resolves.toMatchObject({ killSwitch: { frozen: true } });

    const check = await app.request("/api/v1/risk/check", post({ positions: [], nav: 1_000_000 }));
    expect(check.status).toBe(200);
    expect((await check.json()) as CheckBody).toMatchObject({ ok: true, halted: false });
  });

  it("audits one risk.blocked entry per refused write", async () => {
    const entries = await listAudit(handle.db, { action: "risk.blocked" });
    expect(entries).toHaveLength(4);
    expect(entries.every((entry) => entry.entityId === accountId)).toBe(true);
    expect(new Set(entries.map((entry) => entry.payload?.operation))).toEqual(
      new Set(["nav", "fills", "derive-portfolio", "apply-gate"]),
    );
    expect(
      entries.every((entry) => entry.payload?.killSwitchReason === "manual drawdown review"),
    ).toBe(true);
    // The refusal is recorded with the request id of the blocked call.
    expect(entries.every((entry) => typeof entry.requestId === "string")).toBe(true);
  });
});

describe("POST /api/v1/risk/reset", () => {
  it("rejects a missing or blank reason with 400", async () => {
    for (const body of [{}, { reason: "" }, { reason: "  " }]) {
      const response = await app.request("/api/v1/risk/reset", post(body));
      expect(response.status).toBe(400);
      expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("re-arms the platform and records the reset reason", async () => {
    const response = await app.request("/api/v1/risk/reset", post({ reason: "review complete" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as MutationBody;
    expect(body.changed).toBe(true);
    expect(body.killSwitch.frozen).toBe(false);
    expect(body.killSwitch.since).toBeNull();
    expect(body.killSwitch.reason).toBe("review complete");

    const status = await riskStatus();
    expect(status.killSwitch.frozen).toBe(false);
    expect(status.killSwitch.reason).toBe("review complete");
  });

  it("is idempotent while already armed", async () => {
    const response = await app.request("/api/v1/risk/reset", post({ reason: "again" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as MutationBody;
    expect(body.changed).toBe(false);
    expect(body.killSwitch.frozen).toBe(false);
    expect(body.killSwitch.reason).toBe("review complete");
  });

  it("audits the real reset and the no-op reset", async () => {
    const entries = await listAudit(handle.db, { action: "risk.reset" });
    // Same-millisecond writes have no stable order, so compare as a set and
    // locate the real reset by payload instead of by index.
    expect(entries.map((entry) => entry.payload?.changed).sort()).toEqual([false, true]);
    const realReset = entries.find((entry) => entry.payload?.changed === true);
    expect(realReset?.payload?.frozenSince).toBe(frozenSince);
    expect(realReset?.payload?.frozenReason).toBe("manual drawdown review");
  });

  it("unlocks the four write endpoints again", async () => {
    const nav = await app.request(
      `/api/v1/paper/accounts/${accountId}/nav`,
      post({ date: JAN_2, nav: 1_000_000 }),
    );
    expect(nav.status).toBe(200);

    const fill = await app.request(
      `/api/v1/paper/accounts/${accountId}/fills`,
      post({ date: JAN_2, symbol: "600519.SH", side: "buy", qty: 100, price: 10 }),
    );
    expect(fill.status).toBe(201);

    const derive = await app.request(
      `/api/v1/paper/accounts/${accountId}/derive-portfolio`,
      post({ asOf: JAN_2 }),
    );
    expect(derive.status).toBe(201);

    const gate = await app.request(`/api/v1/paper/accounts/${accountId}/apply-gate`, post({}));
    expect(gate.status).toBe(200);

    const detail = (await (
      await app.request(`/api/v1/paper/accounts/${accountId}`)
    ).json()) as DetailBody;
    expect(detail.nav).toHaveLength(1);
    expect(detail.fills).toHaveLength(1);
    expect(detail.gateRecords.paper).not.toBeNull();
  });
});

describe("POST /api/v1/risk/check", () => {
  it("passes a clean snapshot", async () => {
    const response = await app.request(
      "/api/v1/risk/check",
      post({
        positions: [{ symbol: "600519.SH", sector: "consumer", marketValue: 40_000 }],
        nav: 1_000_000,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as CheckBody;
    expect(body.ok).toBe(true);
    expect(body.violations).toEqual([]);
    expect(body.actions).toEqual([]);
    expect(body.halted).toBe(false);
  });

  it("reports a single-name breach without rejecting the request", async () => {
    const response = await app.request(
      "/api/v1/risk/check",
      post({
        positions: [{ symbol: "600519.SH", sector: "consumer", marketValue: 60_000 }],
        nav: 1_000_000,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as CheckBody;
    expect(body.ok).toBe(false);
    expect(body.violations.map((violation) => violation.code)).toContain("single-name-limit");
    expect(body.violations[0]?.message).toContain("5.00%");
  });

  it("reports sector and net-exposure breaches from explicit inputs", async () => {
    const sector = (await (
      await app.request(
        "/api/v1/risk/check",
        post({
          positions: [],
          nav: 1_000_000,
          sectorExposure: { financials: 0.16 },
        }),
      )
    ).json()) as CheckBody;
    expect(sector.ok).toBe(false);
    expect(sector.violations.map((violation) => violation.code)).toContain("sector-limit");

    const net = (await (
      await app.request(
        "/api/v1/risk/check",
        post({ positions: [], nav: 1_000_000, netExposurePct: -0.25 }),
      )
    ).json()) as CheckBody;
    expect(net.ok).toBe(false);
    expect(net.violations.map((violation) => violation.code)).toContain("net-exposure-limit");
  });

  it("reports invalid input instead of throwing (fail-closed)", async () => {
    for (const nav of [0, -1]) {
      const body = (await (
        await app.request("/api/v1/risk/check", post({ positions: [], nav }))
      ).json()) as CheckBody;
      expect(body.ok).toBe(false);
      expect(body.violations[0]?.code).toBe("invalid-input");
    }
  });

  it("escalates through the circuit breakers", async () => {
    const stopNew = (await (
      await app.request(
        "/api/v1/risk/check",
        post({ positions: [], nav: 1_000_000, dailyPnlPct: -0.025 }),
      )
    ).json()) as CheckBody;
    expect(stopNew.ok).toBe(false);
    expect(stopNew.actions).toEqual(["stop-new"]);
    expect(stopNew.halted).toBe(false);

    const liquidate = (await (
      await app.request(
        "/api/v1/risk/check",
        post({ positions: [], nav: 1_000_000, drawdownPct: 0.21 }),
      )
    ).json()) as CheckBody;
    expect(liquidate.ok).toBe(false);
    expect(liquidate.actions).toEqual(["liquidate"]);
    expect(liquidate.halted).toBe(true);

    const halve = (await (
      await app.request(
        "/api/v1/risk/check",
        post({ positions: [], nav: 1_000_000, drawdownPct: 0.12 }),
      )
    ).json()) as CheckBody;
    expect(halve.actions).toEqual(["halve"]);
    expect(halve.halted).toBe(false);
  });

  it("400s for an invalid body and never touches the kill-switch state", async () => {
    const invalid = await app.request("/api/v1/risk/check", post({ positions: [] }));
    expect(invalid.status).toBe(400);

    const status = await riskStatus();
    expect(status.killSwitch.frozen).toBe(false);
  });
});

describe("operator attribution", () => {
  it("records the signed-in user for a freeze and the matching reset", async () => {
    const kill = await operatorApp.request(
      "/api/v1/risk/kill",
      postAs("session=test", { reason: "operator freeze" }),
    );
    expect(kill.status).toBe(200);
    expect(((await kill.json()) as MutationBody).killSwitch.actorId).toBe(OPERATOR_ID);

    const reset = await operatorApp.request(
      "/api/v1/risk/reset",
      postAs("session=test", { reason: "operator reset" }),
    );
    expect(reset.status).toBe(200);
    const resetBody = (await reset.json()) as MutationBody;
    expect(resetBody.killSwitch.actorId).toBe(OPERATOR_ID);
    expect(resetBody.killSwitch.frozen).toBe(false);

    const killAudit = await listAudit(handle.db, { action: "risk.kill" });
    const latest = killAudit[0];
    expect(latest?.actorId).toBe(OPERATOR_ID);
    expect(latest?.payload?.actorId).toBe(OPERATOR_ID);
    expect(latest?.payload?.changed).toBe(true);
  });
});
