import { randomUUID } from "node:crypto";
import { type AgentMessage, MOCK_MODEL, type StopReason, type StreamEvent } from "@epoch/agent";
import type { Auth } from "@epoch/auth";
import {
  createDatabase,
  createTeamRun,
  type DatabaseHandle,
  listUsageEvents,
  schema,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import type { AppDependencies } from "../context";
import { TtlCache } from "../lib/cache";
import type { AgentProviderRuntime } from "./provider";
import { AgentService } from "./service";
import type { RoleRunner } from "./team";
import { replayMessageUsage } from "./usage";

const logger = pino({ level: "silent" });

const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};

let handle: DatabaseHandle;
let messageSeq = 0;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await handle.db.insert(schema.users).values([
    { id: "user-a", name: "User A", email: "a@example.com" },
    { id: "user-b", name: "User B", email: "b@example.com" },
    { id: "user-empty", name: "Empty User", email: "empty@example.com" },
  ]);
});

afterAll(async () => {
  await handle.close();
});

function nextId(prefix: string): { id: string; timestamp: number } {
  messageSeq += 1;
  return { id: `${prefix}-${messageSeq}`, timestamp: messageSeq };
}

function systemMessage(content: string): AgentMessage {
  return { ...nextId("system"), role: "system", content };
}

function userMessage(content: string): AgentMessage {
  return { ...nextId("user"), role: "user", content };
}

function assistantMessage(input: {
  text?: string;
  totalTokens?: number;
  stopReason?: StopReason;
}): AgentMessage {
  const totalTokens = input.totalTokens ?? 0;
  return {
    ...nextId("assistant"),
    role: "assistant",
    content: [{ type: "text", text: input.text ?? "ok" }],
    provider: "test",
    model: "base-model",
    usage: { input: 0, output: totalTokens, totalTokens },
    stopReason: input.stopReason ?? "stop",
  };
}

describe("replayMessageUsage", () => {
  it("reports zero for an empty transcript", () => {
    expect(replayMessageUsage([])).toEqual({
      used: 0,
      real: 0,
      estimatedTokens: 0,
      estimated: false,
    });
  });

  it("sums provider-reported usage without flagging estimates", () => {
    const usage = replayMessageUsage([
      systemMessage("sys"),
      userMessage("hello"),
      assistantMessage({ totalTokens: 12 }),
    ]);
    expect(usage).toEqual({ used: 12, real: 12, estimatedTokens: 0, estimated: false });
  });

  it("estimates the transcript prefix for a turn whose provider omitted usage", () => {
    // 4 + 8 + 4 characters = 16 → ceil(16 / 4) = 4 tokens.
    const usage = replayMessageUsage([
      systemMessage("1234"),
      userMessage("12345678"),
      assistantMessage({ text: "1234" }),
    ]);
    expect(usage).toEqual({ used: 4, real: 0, estimatedTokens: 4, estimated: true });
  });

  it("mixes real and estimated turns and never charges failed turns", () => {
    const usage = replayMessageUsage([
      systemMessage("1234"), // 4 chars
      userMessage("12345678"), // 12 chars
      assistantMessage({ text: "1234", totalTokens: 7 }), // real: 7
      assistantMessage({ text: "1234", stopReason: "error" }), // not charged
      assistantMessage({ text: "1234" }), // 24 chars → ceil(24 / 4) = 6
    ]);
    expect(usage).toEqual({ used: 13, real: 7, estimatedTokens: 6, estimated: true });
  });
});

/** Deterministic provider that reports a fixed real usage — no network, no tools. */
function providerWithUsage(totalTokens: number): AgentProviderRuntime {
  return {
    kind: "mock",
    label: "Test model",
    model: MOCK_MODEL,
    streamFn: async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text_delta", delta: "ok" };
      yield {
        type: "done",
        stopReason: "stop",
        usage: { input: totalTokens, output: 0, totalTokens },
      };
    },
    summarize: async () => "summary",
  };
}

/** Same shape, but the provider omits usage, forcing the estimate path. */
function providerWithoutUsage(): AgentProviderRuntime {
  return {
    kind: "mock",
    label: "Test model",
    model: MOCK_MODEL,
    streamFn: async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done", stopReason: "stop" };
    },
    summarize: async () => "summary",
  };
}

function createService(provider: AgentProviderRuntime): AgentService {
  return new AgentService({
    db: handle.db,
    cache: new TtlCache(),
    logger,
    provider,
    maxTurns: 2,
    autoCompact: false,
    // Usage accounting must not depend on the routing rollout switch.
    routing: { enabled: false, env: { AGENT_MODEL: MOCK_MODEL.id } },
  });
}

async function runOnce(service: AgentService, sessionId: string, userId = "user-a"): Promise<void> {
  await service.prompt(sessionId, "Analyze AAPL", "prompt", userId);
  await service.waitForIdle(sessionId);
}

describe("AgentService.usage", () => {
  it("aggregates real and estimated spend per session from persisted messages", async () => {
    const realService = createService(providerWithUsage(5));
    const realSession = await realService.createSession({ userId: "user-a", title: "Real usage" });
    await runOnce(realService, realSession.id);
    await runOnce(realService, realSession.id);

    const estimatedService = createService(providerWithoutUsage());
    const estimatedSession = await estimatedService.createSession({
      userId: "user-a",
      title: "Estimated usage",
    });
    await runOnce(estimatedService, estimatedSession.id);

    const report = await realService.usage("user-a", {});
    expect(report.sessions).toHaveLength(2);

    const realEntry = report.sessions.find((session) => session.id === realSession.id);
    expect(realEntry).toMatchObject({
      title: "Real usage",
      model: MOCK_MODEL.id,
      used: 10,
      estimated: false,
    });
    expect(realEntry?.updatedAt).toBeTruthy();

    const estimatedEntry = report.sessions.find((session) => session.id === estimatedSession.id);
    expect(estimatedEntry?.estimated).toBe(true);
    expect(estimatedEntry?.used).toBeGreaterThan(0);

    expect(report.totals).toEqual({
      used: (realEntry?.used ?? 0) + (estimatedEntry?.used ?? 0),
      estimated: true,
      // Additive split of `used`: the real session contributed only provider
      // usage, the estimated one only a character estimate.
      real: realEntry?.used ?? 0,
      estimatedTokens: estimatedEntry?.used ?? 0,
    });

    // `limit` caps the aggregate on the service side too (the route also caps it).
    const limited = await realService.usage("user-a", { limit: 1 });
    expect(limited.sessions).toHaveLength(1);
  });

  it("narrows to one session and enforces the same ownership rules as getSession", async () => {
    const service = createService(providerWithUsage(3));
    const session = await service.createSession({ userId: "user-a", title: "Single" });
    await runOnce(service, session.id);

    const single = await service.usage("user-a", { sessionId: session.id });
    expect(single.sessions).toHaveLength(1);
    expect(single.sessions[0]).toMatchObject({ id: session.id, used: 3, estimated: false });
    expect(single.totals).toEqual({
      used: 3,
      estimated: false,
      real: 3,
      estimatedTokens: 0,
    });

    await expect(service.usage("user-b", { sessionId: session.id })).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(service.usage("user-a", { sessionId: randomUUID() })).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });

  it("returns an empty report for anonymous callers and users without sessions", async () => {
    const service = createService(providerWithUsage(1));
    const empty = {
      sessions: [],
      totals: { used: 0, estimated: false, real: 0, estimatedTokens: 0 },
      byRole: {},
      events: [],
    };
    await expect(service.usage(null, {})).resolves.toEqual(empty);
    await expect(service.usage("user-empty", {})).resolves.toEqual(empty);
  });
});

/**
 * The ledger half of the report: every charged turn is attributed to a role, and
 * a team run — which has no chat session — is attributed to its run id instead.
 */
describe("AgentService role attribution", () => {
  it("writes one role='assistant' event per charged turn and reports byRole/events", async () => {
    const service = createService(providerWithUsage(4));
    const session = await service.createSession({ userId: "user-a", title: "Attributed" });
    await runOnce(service, session.id);
    await runOnce(service, session.id);

    const report = await service.usage("user-a", { sessionId: session.id });
    expect(report.byRole).toEqual({
      assistant: { tokens: 8, real: 8, estimated: 0, calls: 2 },
    });
    expect(report.events).toHaveLength(2);
    expect(report.events[0]).toMatchObject({
      sessionId: session.id,
      runId: null,
      role: "assistant",
      model: MOCK_MODEL.id,
      tokens: 4,
      estimated: false,
      task: null,
    });
    expect(report.events.every((event) => event.createdAt.length > 0)).toBe(true);
    // The replay totals are unchanged and stay consistent with the ledger here.
    expect(report.totals).toEqual({ used: 8, estimated: false, real: 8, estimatedTokens: 0 });
  });

  it("marks estimated turns in the ledger too", async () => {
    const service = createService(providerWithoutUsage());
    const session = await service.createSession({ userId: "user-a", title: "Estimated ledger" });
    await runOnce(service, session.id);

    const report = await service.usage("user-a", { sessionId: session.id });
    expect(report.byRole.assistant?.estimated).toBeGreaterThan(0);
    expect(report.byRole.assistant?.real).toBe(0);
    expect(report.byRole.assistant?.calls).toBe(1);
    expect(report.events[0]?.estimated).toBe(true);
    expect(report.events[0]?.tokens).toBeGreaterThan(0);
  });

  it("attributes research-team role calls to the run id (there is no session)", async () => {
    const hypothesis = {
      economicClaim: "Team attribution is recorded for every role call.",
      dependentVariable: "next-day close-to-close return",
      predictors: ["sma20"],
      sample: {
        universe: "600519.SH",
        start: "2018-01-01",
        end: "2025-12-31",
        frequency: "1d",
      },
      nullHypothesis: "The fixture is not a real hypothesis.",
    };
    const runner: RoleRunner = async (role, _prompt, _context, onUsage) => {
      await onUsage?.({
        role,
        task: "reason",
        model: "team-model",
        tokens: 11,
        estimated: false,
      });
      // The default gates deny after the proposer, so one role call is enough to
      // prove the wiring; a scripted artifact is only needed for that call.
      if (role !== "proposer") throw new Error(`unexpected role ${role}`);
      return hypothesis;
    };

    const service = new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider: providerWithUsage(1),
      maxTurns: 2,
      autoCompact: false,
      routing: { enabled: false, env: { AGENT_MODEL: MOCK_MODEL.id } },
      team: { runner },
    });

    const result = await service.runTeam({ question: "Team attribution" });
    expect(result.status).toBe("halted");

    const events = await listUsageEvents(handle.db, { runId: result.runId });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sessionId: null,
      runId: result.runId,
      role: "proposer",
      model: "team-model",
      tokens: 11,
      estimated: false,
      task: "reason",
    });

    // The HTTP route persists the run after it completes; do the same here so
    // the event becomes owner-attributable for the aggregate report.
    await createTeamRun(handle.db, {
      question: "Team attribution",
      result,
      userId: "user-a",
    });

    const report = await service.usage("user-a");
    expect(report.byRole.proposer?.tokens).toBe(11);
    expect(report.byRole.proposer?.calls).toBe(1);
    expect(report.byRole.proposer?.real).toBe(11);
    expect(report.events.some((event) => event.runId === result.runId)).toBe(true);
  });
});

function makeApp(agent: AgentService | null, auth: Auth | null) {
  const deps: AppDependencies = {
    db: handle.db,
    cache: new TtlCache(),
    auth,
    agent,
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
        const cookies = headers.get("cookie");
        const userId = resolveUserId(cookies);
        if (!userId) return null;
        return {
          user: {
            id: userId,
            name: userId,
            email: `${userId}@example.com`,
            // P4 session contract: every signed-in user carries a platform role.
            role: "researcher",
          },
        };
      },
    },
  } as unknown as Auth;
}

describe("GET /api/v1/agent/usage", () => {
  it("returns per-session usage and totals for the signed-in user", async () => {
    const service = createService(providerWithUsage(4));
    const session = await service.createSession({ userId: "user-a", title: "HTTP usage" });
    await runOnce(service, session.id);

    const auth = stubAuth((cookie) => (cookie === "session=user-a" ? "user-a" : null));
    const app = makeApp(service, auth);

    const response = await app.request("/api/v1/agent/usage", {
      headers: { cookie: "session=user-a" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sessions: Array<{
        id: string;
        title: string;
        model: string;
        used: number;
        estimated: boolean;
      }>;
      totals: { used: number; estimated: boolean; real: number; estimatedTokens: number };
      byRole: Record<string, { tokens: number; real: number; estimated: number; calls: number }>;
      events: Array<{
        role: string;
        model: string;
        tokens: number;
        estimated: boolean;
        createdAt: string;
      }>;
    };
    const entry = body.sessions.find((item) => item.id === session.id);
    expect(entry).toMatchObject({
      title: "HTTP usage",
      model: MOCK_MODEL.id,
      used: 4,
      estimated: false,
    });
    expect(body.totals.used).toBeGreaterThanOrEqual(4);
    expect(body.totals.estimated).toBe(true); // the estimate fixture earlier in this file
    // The role-attributed ledger extension is on the wire too.
    expect(body.totals.real + body.totals.estimatedTokens).toBe(body.totals.used);
    expect(body.byRole.assistant?.tokens).toBeGreaterThanOrEqual(4);
    expect(body.byRole.assistant?.calls).toBeGreaterThanOrEqual(1);
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.events[0]).toMatchObject({ role: "assistant", estimated: false });
    expect(typeof body.events[0]?.createdAt).toBe("string");
  });

  it("narrows to one session with ?sessionId=", async () => {
    const service = createService(providerWithUsage(2));
    const session = await service.createSession({ userId: "user-a", title: "Single HTTP" });
    await runOnce(service, session.id);
    const app = makeApp(
      service,
      stubAuth((cookie) => (cookie === "session=user-a" ? "user-a" : null)),
    );

    const response = await app.request(`/api/v1/agent/usage?sessionId=${session.id}`, {
      headers: { cookie: "session=user-a" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sessions: Array<{ id: string; used: number }>;
      totals: { used: number };
    };
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]).toMatchObject({ id: session.id, used: 2 });
    expect(body.totals.used).toBe(2);
  });

  it("requires a session when authentication is enabled", async () => {
    const service = createService(providerWithUsage(1));
    const app = makeApp(
      service,
      stubAuth((cookie) => (cookie === "session=user-a" ? "user-a" : null)),
    );

    const anonymous = await app.request("/api/v1/agent/usage");
    expect(anonymous.status).toBe(401);
    expect(((await anonymous.json()) as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    );
  });

  it("does not leak another user's session (403) and 404s an unknown id", async () => {
    const service = createService(providerWithUsage(1));
    const session = await service.createSession({ userId: "user-a" });
    const app = makeApp(
      service,
      stubAuth((cookie) =>
        cookie === "session=user-a" ? "user-a" : cookie === "session=user-b" ? "user-b" : null,
      ),
    );

    const foreign = await app.request(`/api/v1/agent/usage?sessionId=${session.id}`, {
      headers: { cookie: "session=user-b" },
    });
    expect(foreign.status).toBe(403);

    const missing = await app.request(`/api/v1/agent/usage?sessionId=${randomUUID()}`, {
      headers: { cookie: "session=user-a" },
    });
    expect(missing.status).toBe(404);
  });

  it("validates the limit query parameter", async () => {
    const service = createService(providerWithUsage(1));
    const app = makeApp(
      service,
      stubAuth((cookie) => (cookie === "session=user-a" ? "user-a" : null)),
    );

    for (const limit of [0, 101, "abc"]) {
      const response = await app.request(`/api/v1/agent/usage?limit=${limit}`, {
        headers: { cookie: "session=user-a" },
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        "VALIDATION_ERROR",
      );
    }
  });

  it("returns 503 when the agent is not configured", async () => {
    const app = makeApp(null, null);
    const response = await app.request("/api/v1/agent/usage");
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "AGENT_DISABLED",
    );
  });

  it("publishes the usage route in the OpenAPI document", () => {
    const app = makeApp(createService(providerWithUsage(1)), null);
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    const route = document.paths?.["/api/v1/agent/usage"];
    expect(route?.get?.operationId).toBe("getAgentUsage");
    const parameterNames = (route?.get?.parameters ?? []).map((parameter) =>
      "name" in parameter ? parameter.name : undefined,
    );
    expect(parameterNames).toEqual(["sessionId", "limit"]);
    expect(route?.get?.responses).toHaveProperty("200");
    expect(route?.get?.responses).toHaveProperty("401");
    expect(route?.get?.responses).toHaveProperty("503");
  });
});

describe("AgentService.modelRouting", () => {
  it("exposes the effective switch and tier models", () => {
    const service = new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider: providerWithUsage(1),
      routing: {
        enabled: true,
        env: {
          AGENT_MODEL: "ignored-default",
          AGENT_FAST_MODEL: "fast-model",
        },
      },
    });
    expect(service.modelRouting).toEqual({
      enabled: true,
      defaultModel: MOCK_MODEL.id,
      fastModel: "fast-model",
      deepModel: null,
    });
  });
});
