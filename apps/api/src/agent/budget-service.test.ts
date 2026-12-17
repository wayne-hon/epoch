import { MOCK_MODEL, type StreamEvent } from "@epoch/agent";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { HttpError } from "../lib/errors";
import type { AgentProviderRuntime } from "./provider";
import { AgentService } from "./service";

const logger = pino({ level: "silent" });

let handle: DatabaseHandle;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
});

afterAll(async () => {
  await handle.close();
});

/**
 * Deterministic provider that reports a fixed real usage — no network, no
 * tools, one assistant message per run.
 */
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

function createService(provider: AgentProviderRuntime, tokenBudget?: number): AgentService {
  return new AgentService({
    db: handle.db,
    cache: new TtlCache(),
    logger,
    provider,
    maxTurns: 2,
    autoCompact: false,
    tokenBudget,
  });
}

async function runOnce(service: AgentService, sessionId: string): Promise<void> {
  await service.prompt(sessionId, "Analyze AAPL", "prompt", null);
  await service.waitForIdle(sessionId);
}

describe("agent session budget", () => {
  it("reports spend and stays unlimited with the default budget (0)", async () => {
    const service = createService(providerWithUsage(3));
    const session = await service.createSession({});
    await runOnce(service, session.id);

    const view = await service.getSession(session.id, null);
    expect(view.budget).toEqual({ limit: 0, used: 3, remaining: null, estimated: false });
  });

  it("rejects a prompt once the session budget is spent", async () => {
    const service = createService(providerWithUsage(3), 2);
    const session = await service.createSession({});

    // The first turn is allowed (2 remaining >= 1 requested), then overspends.
    await runOnce(service, session.id);
    const view = await service.getSession(session.id, null);
    expect(view.budget).toEqual({ limit: 2, used: 3, remaining: 0, estimated: false });

    let thrown: unknown;
    try {
      await service.prompt(session.id, "One more question", "prompt", null);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    const error = thrown as HttpError;
    expect(error.status).toBe(429);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(error.details).toMatchObject({ limit: 2, used: 3, remaining: 0 });
  });

  it("checks the budget again before continuing a tool loop", async () => {
    let requests = 0;
    const provider = providerWithUsage(3);
    provider.streamFn = async function* () {
      requests++;
      yield { type: "tool_call_start", index: 0, id: "test", name: "unavailable" };
      yield { type: "tool_call_end", index: 0, arguments: "{}" };
      yield { type: "done", stopReason: "toolUse", usage: { totalTokens: 3 } };
    };
    const service = createService(provider, 3);
    const session = await service.createSession({});
    await runOnce(service, session.id);
    const view = await service.getSession(session.id, null);
    expect(requests).toBe(1);
    expect(view.budget.used).toBe(3);
    expect(view.messages.at(-1)).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("budget exhausted"),
    });
  });

  it("estimates spend when the provider omits usage and marks it estimated", async () => {
    const service = createService(providerWithoutUsage(), 0);
    const session = await service.createSession({});
    await runOnce(service, session.id);

    const view = await service.getSession(session.id, null);
    expect(view.budget.limit).toBe(0);
    expect(view.budget.estimated).toBe(true);
    expect(view.budget.used).toBeGreaterThan(0);
  });

  it("rebuilds spend from the persisted transcript after a service restart", async () => {
    const first = createService(providerWithUsage(4), 0);
    const session = await first.createSession({});
    await runOnce(first, session.id);

    // A fresh service holds no in-memory budget: used must come from stored
    // assistant usage, not from zero.
    const second = createService(providerWithUsage(4), 3);
    const view = await second.getSession(session.id, null);
    expect(view.budget).toEqual({ limit: 3, used: 4, remaining: 0, estimated: false });
    await expect(second.prompt(session.id, "Again", "prompt", null)).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
      status: 429,
    });
  });

  it("exposes the budget on GET session and returns 429 BUDGET_EXCEEDED over HTTP", async () => {
    const service = createService(providerWithUsage(3), 2);
    const cache = new TtlCache();
    const app = createApp({
      db: handle.db,
      cache,
      auth: null,
      agent: service,
      config: {
        version: "test",
        apiUrl: "http://localhost:4000",
        webOrigin: "http://localhost:3000",
        trustedOrigins: ["http://localhost:3000"],
      },
      logger,
    });

    const created = await app.request("/api/v1/agent/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };

    const initial = await app.request(`/api/v1/agent/sessions/${session.id}`);
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as { budget: unknown };
    expect(initialBody.budget).toEqual({ limit: 2, used: 0, remaining: 2, estimated: false });

    const prompt = await app.request(`/api/v1/agent/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Analyze AAPL", mode: "prompt" }),
    });
    expect(prompt.status).toBe(202);
    await service.waitForIdle(session.id);

    const spent = await app.request(`/api/v1/agent/sessions/${session.id}`);
    const spentBody = (await spent.json()) as { budget: unknown };
    expect(spentBody.budget).toEqual({ limit: 2, used: 3, remaining: 0, estimated: false });

    const rejected = await app.request(`/api/v1/agent/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Again", mode: "prompt" }),
    });
    expect(rejected.status).toBe(429);
    const rejectedBody = (await rejected.json()) as {
      error: { code: string; requestId: string; details: { limit: number; remaining: number } };
    };
    expect(rejectedBody.error.code).toBe("BUDGET_EXCEEDED");
    expect(rejectedBody.error.requestId).toBeTruthy();
    expect(rejectedBody.error.details).toMatchObject({ limit: 2, remaining: 0 });
  });
});

it("keeps charged tokens, archives outputs and drops prior instructions across a daily rollover", async () => {
  const service = createService(providerWithUsage(5));
  await handle.db
    .insert(schema.users)
    .values({ id: "researcher", name: "researcher", email: "researcher@example.invalid" });
  const s = await service.createSession({ userId: "researcher", presetId: "dragon" });
  await service.prompt(s.id, "yesterday only", "prompt", "researcher");
  await service.waitForIdle(s.id);
  await service.rollover(s.id, "researcher", "paired evidence");
  const reloaded = createService(providerWithUsage(5));
  const view = await reloaded.getSession(s.id, "researcher");
  expect(view.messages.map((m) => m.role)).toEqual(["system", "summary"]);
  expect(view.budget.used).toBe(5);
  expect(await reloaded.files(s.id, "researcher")).toMatchObject([{ content: "ok" }]);
  await expect(reloaded.files(s.id, null)).rejects.toMatchObject({ status: 403 });
  await reloaded.deleteSession(s.id, "researcher");
  expect(
    (await handle.db.select().from(schema.agentCompactions)).some((c) => c.sessionId === s.id),
  ).toBe(false);
});
