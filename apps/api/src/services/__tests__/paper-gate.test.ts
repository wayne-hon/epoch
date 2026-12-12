import type { Auth } from "@epoch/auth";
import {
  appendPaperFill,
  createDatabase,
  createPaperAccount,
  type DatabaseHandle,
  getStrategy,
  listAudit,
  listStrategyGates,
  transitionStrategy,
  upsertPaperNav,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { TtlCache } from "../../lib/cache";
import { PAPER_GATE_PROMOTIONS } from "../paper-gate";

/**
 * HTTP tests for `POST /api/v1/paper/accounts/{id}/apply-gate` — the endpoint
 * that turns a paper book into a *stored* gate verdict and (optionally) a
 * strategy promotion.
 *
 * The suite drives the real app against a migrated in-memory SQLite database, so
 * the route, the zod body validation, the repository upsert and the pure gate
 * evaluation are exercised together. The book is seeded through the repository
 * (the NAV/fill endpoints already have their own HTTP suite) and the lifecycle
 * is seeded through `transitionStrategy`, which is what an operator would have
 * done before asking for a promotion.
 */

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 0, 1);

const logger = pino({ level: "silent" });
const JSON_HEADERS = { "content-type": "application/json" };
/** POST with a JSON body; omitting `body` sends no body at all (the route allows it). */
const post = (body?: unknown) =>
  body === undefined
    ? { method: "POST" as const }
    : { method: "POST" as const, headers: JSON_HEADERS, body: JSON.stringify(body) };

const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

interface GateRecordBody {
  id: string;
  strategyId: string;
  accountId: string;
  gate: "paper" | "small_capital";
  status: "passed" | "failed" | "pending";
  metrics: { days: number };
  checks: Array<{ label: string; passed: boolean }>;
  reasons: string[];
  evaluatedAt: string;
  evaluatedDay: string;
  createdAt: string;
}

interface ApplyGateBody {
  gate: "paper" | "small_capital";
  status: "passed" | "failed" | "pending";
  strategyId: string;
  metrics: { days: number; cumulativeReturn: number | null };
  checks: Array<{ label: string; passed: boolean; value: number; threshold: number }>;
  reasons: string[];
  recordId: string;
  evaluatedAt: string;
  evaluatedDay: string;
  transition?: { from: string; to: string };
}

interface DetailBody {
  gates: Record<"paper" | "smallCapital", { status: string }>;
  gateRecords: Record<"paper" | "smallCapital", GateRecordBody | null>;
}

function tradingDay(index: number): string {
  return new Date(START + index * DAY_MS).toISOString().slice(0, 10);
}

let handle: DatabaseHandle;
let db: DatabaseHandle["db"];
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;

/** Creates an account plus a rising/falling 60-day book and one fill. */
async function seedBook(options: {
  strategyId: string;
  days: number;
  dailyReturn?: number;
  initialCapital?: number;
  fill?: boolean;
}): Promise<{ accountId: string }> {
  const initialCapital = options.initialCapital ?? 1_000_000;
  const account = await createPaperAccount(db, {
    strategyId: options.strategyId,
    name: `${options.strategyId} book`,
    initialCapital,
  });
  const dailyReturn = options.dailyReturn ?? 0.002;
  for (let index = 0; index < options.days; index += 1) {
    await upsertPaperNav(db, account.id, {
      date: tradingDay(index),
      nav: initialCapital * (1 + dailyReturn) ** index,
    });
  }
  if (options.fill ?? true) {
    await appendPaperFill(db, account.id, {
      date: tradingDay(30),
      symbol: "600519.SH",
      side: "buy",
      qty: 100,
      price: 1_600,
    });
  }
  return { accountId: account.id };
}

/** Registers a strategy lifecycle and returns the state it now sits in. */
async function seedLifecycle(strategyId: string, state: "draft" | "probation" | "active") {
  await transitionStrategy(db, strategyId, "draft");
  if (state === "probation" || state === "active") {
    await transitionStrategy(db, strategyId, "probation");
  }
  if (state === "active") await transitionStrategy(db, strategyId, "active");
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  db = handle.db;
  const config = {
    version: "test",
    apiUrl: "http://localhost:4000",
    webOrigin: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  };
  app = createApp({ db, cache: new TtlCache(), auth: null, config, logger });
  authApp = createApp({ db, cache: new TtlCache(), auth: noSessionAuth, config, logger });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("POST /api/v1/paper/accounts/{id}/apply-gate", () => {
  it("stores a pending verdict without a promotion for a short book", async () => {
    const { accountId } = await seedBook({ strategyId: "pending-book", days: 5 });

    const response = await app.request(`/api/v1/paper/accounts/${accountId}/apply-gate`, post());
    expect(response.status).toBe(200);
    const body = (await response.json()) as ApplyGateBody;

    expect(body.gate).toBe("paper");
    expect(body.status).toBe("pending");
    expect(body.strategyId).toBe("pending-book");
    expect(body.metrics.days).toBe(5);
    expect(body.recordId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.evaluatedDay).toBe(new Date().toISOString().slice(0, 10));
    expect(body.transition).toBeUndefined();

    // Pending does NOT masquerade as passed: the stored row says pending.
    const records = await listStrategyGates(db, { accountId });
    expect(records).toHaveLength(1);
    expect(records[0]!.status).toBe("pending");
    expect(records[0]!.id).toBe(body.recordId);

    const detail = await app.request(`/api/v1/paper/accounts/${accountId}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as DetailBody;
    expect(detailBody.gateRecords.paper!.id).toBe(body.recordId);
    expect(detailBody.gateRecords.paper!.status).toBe("pending");
    // Never applied: the GATE 03 record is absent, not a fabricated one.
    expect(detailBody.gateRecords.smallCapital).toBeNull();
  });

  it("stores a passed GATE 02 verdict and promotes probation -> active", async () => {
    const strategyId = "promote-02";
    const { accountId } = await seedBook({ strategyId, days: 60 });
    await seedLifecycle(strategyId, "probation");

    const response = await app.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "paper", applyTransition: true }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ApplyGateBody;

    expect(body.status).toBe("passed");
    expect(body.reasons).toEqual([]);
    expect(body.transition).toEqual({ from: "probation", to: "active" });
    expect(body.metrics.cumulativeReturn).toBeGreaterThan(0);

    const lifecycle = await getStrategy(db, strategyId);
    expect(lifecycle!.state).toBe("active");

    // The verdict is stored against the strategy, and the detail endpoint shows
    // the persisted record next to the freshly computed verdict.
    const records = await listStrategyGates(db, { strategyId });
    expect(records).toHaveLength(1);
    expect(records[0]!.status).toBe("passed");
    expect(records[0]!.gate).toBe("paper");

    const detail = await app.request(`/api/v1/paper/accounts/${accountId}`);
    const detailBody = (await detail.json()) as DetailBody;
    expect(detailBody.gates.paper.status).toBe("passed");
    expect(detailBody.gateRecords.paper!.status).toBe("passed");
  });

  it("replaces a same-day verdict in place (idempotent) and refuses a repeated promotion", async () => {
    const strategyId = "idempotent-02";
    const { accountId } = await seedBook({ strategyId, days: 60 });
    await seedLifecycle(strategyId, "probation");

    const first = await app.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "paper", applyTransition: true }),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as ApplyGateBody;

    // Same gate, same day, no transition: the day's record is replaced, not
    // duplicated, and keeps its identity.
    const second = await app.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "paper" }),
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as ApplyGateBody;
    expect(secondBody.recordId).toBe(firstBody.recordId);
    expect(await listStrategyGates(db, { accountId, gate: "paper" })).toHaveLength(1);

    // The strategy is already active: probation -> active is no longer a legal
    // transition, so asking to promote again is a 422 (not a silent no-op).
    const repeated = await app.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "paper", applyTransition: true }),
    );
    expect(repeated.status).toBe(422);
    const repeatedBody = (await repeated.json()) as {
      error: { code: string; details: { current: string } };
    };
    expect(repeatedBody.error.code).toBe("UNPROCESSABLE_ENTITY");
    expect(repeatedBody.error.details.current).toBe("active");
    expect((await getStrategy(db, strategyId))!.state).toBe("active");
    // The refused promotion does not erase the evidence that passed.
    expect((await listStrategyGates(db, { accountId }))[0]!.status).toBe("passed");
  });

  it("promotes active -> weighted on GATE 03 alone", async () => {
    const strategyId = "promote-03";
    const { accountId } = await seedBook({ strategyId, days: 60 });
    await seedLifecycle(strategyId, "active");

    const response = await app.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "small_capital", applyTransition: true }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ApplyGateBody;
    expect(body.gate).toBe("small_capital");
    expect(body.status).toBe("passed");
    expect(body.transition).toEqual(PAPER_GATE_PROMOTIONS.small_capital);

    const lifecycle = await getStrategy(db, strategyId);
    expect(lifecycle!.state).toBe("weighted");

    // GATE 02 was never applied: its record slot stays empty.
    const detail = await app.request(`/api/v1/paper/accounts/${accountId}`);
    const detailBody = (await detail.json()) as DetailBody;
    expect(detailBody.gateRecords.paper).toBeNull();
    expect(detailBody.gateRecords.smallCapital!.gate).toBe("small_capital");
  });

  it("422s when the strategy is not in the guarded origin state, and never demotes", async () => {
    // A passing book whose strategy is still `draft`: promotion is refused.
    const draftStrategy = "promote-from-draft";
    const draftBook = await seedBook({ strategyId: draftStrategy, days: 60 });
    await seedLifecycle(draftStrategy, "draft");

    const draftResponse = await app.request(
      `/api/v1/paper/accounts/${draftBook.accountId}/apply-gate`,
      post({ gate: "paper", applyTransition: true }),
    );
    expect(draftResponse.status).toBe(422);
    const draftBody = (await draftResponse.json()) as {
      error: { details: { current: string; expectedFrom: string } };
    };
    expect(draftBody.error.details.current).toBe("draft");
    expect(draftBody.error.details.expectedFrom).toBe("probation");
    expect((await getStrategy(db, draftStrategy))!.state).toBe("draft");
    // The refused attempt is audited, not lost: a 422 still leaves a trail.
    const refusedAudit = await listAudit(db, {
      action: "paper.gate",
      entityId: draftBook.accountId,
      limit: 10,
    });
    expect(refusedAudit).toHaveLength(1);
    expect(refusedAudit[0]!.payload).toMatchObject({
      status: "passed",
      promotionRequested: true,
      transition: null,
    });
    expect(
      (refusedAudit[0]!.payload as { promotionRefused: { status: number } }).promotionRefused
        .status,
    ).toBe(422);

    // A failing book that asks to promote: 422, the verdict is kept, and the
    // strategy is untouched (a gate must not demote).
    const failingStrategy = "failing-book";
    const failingBook = await seedBook({
      strategyId: failingStrategy,
      days: 60,
      dailyReturn: -0.001,
      fill: false,
    });
    await seedLifecycle(failingStrategy, "probation");

    const failingResponse = await app.request(
      `/api/v1/paper/accounts/${failingBook.accountId}/apply-gate`,
      post({ gate: "paper", applyTransition: true }),
    );
    expect(failingResponse.status).toBe(422);
    const failingBody = (await failingResponse.json()) as {
      error: { message: string; details: { status: string } };
    };
    expect(failingBody.error.details.status).toBe("failed");
    expect(failingBody.error.message).toContain("never demotes");
    expect((await getStrategy(db, failingStrategy))!.state).toBe("probation");
    const stored = await listStrategyGates(db, { accountId: failingBook.accountId });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.status).toBe("failed");
  });

  it("records a paper.gate audit entry with the actor and transition", async () => {
    const strategyId = "audited";
    const { accountId } = await seedBook({ strategyId, days: 60 });
    await seedLifecycle(strategyId, "probation");

    await app.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "paper", applyTransition: true }),
    );

    const audit = await listAudit(db, { action: "paper.gate", entityId: accountId, limit: 10 });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.entity).toBe("paper_account");
    expect(audit[0]!.payload).toMatchObject({
      accountId,
      strategyId,
      gate: "paper",
      status: "passed",
      promotionRequested: true,
      promotionRefused: null,
      transition: { from: "probation", to: "active" },
    });
  });

  it("400s for an invalid gate, 401s without a session, 404s for an unknown account", async () => {
    const { accountId } = await seedBook({ strategyId: "http-errors", days: 5, fill: false });

    for (const body of [{ gate: "code" }, { gate: 2 }, { applyTransition: "yes" }]) {
      const response = await app.request(
        `/api/v1/paper/accounts/${accountId}/apply-gate`,
        post(body),
      );
      expect(response.status).toBe(400);
      const parsed = (await response.json()) as { error: { code: string } };
      expect(parsed.error.code).toBe("VALIDATION_ERROR");
    }

    const missing = await app.request(
      "/api/v1/paper/accounts/00000000-0000-4000-8000-000000000000/apply-gate",
      post(),
    );
    expect(missing.status).toBe(404);

    const nonUuid = await app.request("/api/v1/paper/accounts/not-a-uuid/apply-gate", post());
    expect(nonUuid.status).toBe(400);

    const denied = await authApp.request(
      `/api/v1/paper/accounts/${accountId}/apply-gate`,
      post({ gate: "paper" }),
    );
    expect(denied.status).toBe(401);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");
  });

  it("is present in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/paper/accounts/{id}/apply-gate");
  });
});
