import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentService } from "../agent/service";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { tickAutomations } from "./service";

/**
 * HTTP + scheduler contract for agent automations.
 *
 * A fake AgentService proves the trigger path creates a session and forwards
 * the stored prompt without needing a model; the scheduler tests drive
 * `tickAutomations` with an injected clock instead of waiting on timers.
 */

const logger = pino({ level: "silent" });
const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};
const SYMBOL = "600519.SH";
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let cache: TtlCache;
const calls: Array<{ sessionId: string; text: string }> = [];

const fakeAgent = {
  createSession: async ({
    userId,
    presetId,
  }: {
    userId: string | null;
    presetId: string | null;
  }) => {
    await handle.db
      .insert(schema.agentSessions)
      .values({ id: SESSION_ID, userId, presetId, model: "mock", provider: "mock" })
      .onConflictDoNothing();
    return { id: SESSION_ID };
  },
  getSession: async () => ({ running: false }),
  prompt: async (sessionId: string, text: string) => {
    calls.push({ sessionId, text });
    return { accepted: true, mode: "prompt" };
  },
} as unknown as AgentService;

function post(body: unknown) {
  return {
    method: "POST" as const,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function put(body: unknown) {
  return {
    method: "PUT" as const,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  cache = new TtlCache();
  app = createApp({
    db: handle.db,
    cache,
    auth: null,
    agent: fakeAgent,
    config: CONFIG,
    logger,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("agent automation routes", () => {
  it("creates a daily schedule, lists it, toggles it and deletes it", async () => {
    const created = await app.request(
      "/api/v1/agent/automations",
      post({
        name: "盘前简报",
        kind: "schedule",
        prompt: "生成今日盘前简报",
        schedule: { time: "08:30" },
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      automation: {
        id: string;
        nextRunAt: string | null;
        enabled: boolean;
        schedule: { time: string };
      };
    };
    expect(createdBody.automation.schedule.time).toBe("08:30");
    expect(createdBody.automation.nextRunAt).not.toBeNull();
    expect(createdBody.automation.enabled).toBe(true);

    const list = await app.request("/api/v1/agent/automations");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { automations: Array<{ id: string }> };
    expect(listBody.automations.map((row) => row.id)).toContain(createdBody.automation.id);

    const toggled = await app.request(
      `/api/v1/agent/automations/${createdBody.automation.id}`,
      put({ enabled: false }),
    );
    expect(toggled.status).toBe(200);
    expect(
      ((await toggled.json()) as { automation: { enabled: boolean } }).automation.enabled,
    ).toBe(false);

    const deleted = await app.request(`/api/v1/agent/automations/${createdBody.automation.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    const after = await app.request("/api/v1/agent/automations");
    const afterBody = (await after.json()) as { automations: Array<{ id: string }> };
    expect(afterBody.automations.map((row) => row.id)).not.toContain(createdBody.automation.id);
  });

  it("rejects a schedule without a time and a condition without a condition", async () => {
    const noTime = await app.request(
      "/api/v1/agent/automations",
      post({ name: "坏任务", kind: "schedule", prompt: "x" }),
    );
    expect(noTime.status).toBe(400);

    const noCondition = await app.request(
      "/api/v1/agent/automations",
      post({ name: "坏任务", kind: "condition", prompt: "x" }),
    );
    expect(noCondition.status).toBe(400);
  });

  it("runs an automation immediately through the agent service", async () => {
    const created = await app.request(
      "/api/v1/agent/automations",
      post({
        name: "立即运行",
        kind: "condition",
        prompt: "分析 600519.SH 的放量情况",
        condition: { symbol: SYMBOL, metric: "price", operator: "gte", value: 1 },
      }),
    );
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { automation: { id: string } }).automation.id;

    calls.length = 0;
    const run = await app.request(`/api/v1/agent/automations/${id}/run`, { method: "POST" });
    expect(run.status).toBe(201);
    const runBody = (await run.json()) as {
      sessionId: string;
      automation: { lastSessionId: string; lastStatus: string };
    };
    expect(runBody.sessionId).toBe(SESSION_ID);
    expect(runBody.automation.lastSessionId).toBe(SESSION_ID);
    expect(runBody.automation.lastStatus).toBe("running");
    expect(calls).toEqual([{ sessionId: SESSION_ID, text: "分析 600519.SH 的放量情况" }]);
  });
});

describe("automation scheduler", () => {
  // A previous test may leave a schedule due under the next test’s injected clock.
  beforeEach(async () => {
    await handle.db.delete(schema.agentAutomations);
    calls.length = 0;
  });
  it("fires a due daily schedule once and advances nextRunAt", async () => {
    const now = new Date(2026, 11, 12, 9, 0, 0);
    const created = await app.request(
      "/api/v1/agent/automations",
      post({
        name: "调度测试",
        kind: "schedule",
        prompt: "调度触发",
        schedule: { time: "08:30" },
      }),
    );
    const id = ((await created.json()) as { automation: { id: string } }).automation.id;
    // Rewind nextRunAt so the injected clock sees it as due.
    await handle.db
      .update(schema.agentAutomations)
      .set({ nextRunAt: new Date(now.getTime() - 60_000) })
      .where(eq(schema.agentAutomations.id, id));
    await tickAutomations({
      db: handle.db,
      agent: fakeAgent,
      cache,
      logger,
      now: () => now,
    });
    const after = await app.request("/api/v1/agent/automations");
    const row = (
      (await after.json()) as { automations: Array<{ id: string; nextRunAt: string }> }
    ).automations.find((candidate) => candidate.id === id);
    expect(row?.nextRunAt).not.toBeNull();
    expect(new Date(row?.nextRunAt ?? 0).getTime()).toBeGreaterThan(now.getTime());
  });

  it("fires a condition once while it stays true, then re-arms when it turns false", async () => {
    const created = await app.request(
      "/api/v1/agent/automations",
      post({
        name: "条件测试",
        kind: "condition",
        prompt: "条件触发",
        condition: { symbol: "TEST.COND", metric: "price", operator: "gte", value: 100 },
        enabled: true,
      }),
    );
    const id = ((await created.json()) as { automation: { id: string } }).automation.id;

    const now = new Date();
    let quote = { price: 150, changePercent: 0.01 };
    const deps = {
      db: handle.db,
      agent: fakeAgent,
      cache,
      logger,
      now: () => now,
      quoteFor: async (symbol: string) => (symbol === "TEST.COND" ? quote : null),
    };
    calls.length = 0;
    await tickAutomations(deps);
    expect(calls).toHaveLength(1);
    await tickAutomations(deps);
    expect(calls).toHaveLength(1);

    quote = { price: 50, changePercent: -0.01 };
    await tickAutomations(deps);
    quote = { price: 150, changePercent: 0.01 };
    await tickAutomations(deps);
    expect(calls).toHaveLength(2);

    const list = await app.request("/api/v1/agent/automations");
    const row = (
      (await list.json()) as { automations: Array<{ id: string; lastStatus: string }> }
    ).automations.find((candidate) => candidate.id === id);
    expect(row?.lastStatus).toBe("running");
  });
});

it("binds only an owned same-mode session, reuses it and pauses on archive or deletion", async () => {
  const { createAutomation, runAutomationNow, updateAutomation } = await import("./service");
  const { db } = handle;
  await db
    .insert(schema.users)
    .values(["a", "b"].map((id) => ({ id, name: id, email: `${id}@example.invalid` })));
  const sessionId = crypto.randomUUID();
  await db
    .insert(schema.agentSessions)
    .values({ id: sessionId, userId: "a", presetId: "dragon", model: "test", provider: "mock" });
  const body = {
    name: "reuse",
    kind: "schedule" as const,
    prompt: "review",
    schedule: { time: "09:00", daysOfWeek: [1] },
    presetId: "dragon",
    sessionId,
  };
  await expect(createAutomation(db, "b", body, fakeAgent)).rejects.toMatchObject({ status: 404 });
  await expect(
    createAutomation(db, "a", { ...body, presetId: "minimal" }, fakeAgent),
  ).rejects.toMatchObject({ status: 400 });
  const row = await createAutomation(db, "a", body, fakeAgent);
  expect(row.sessionId).toBe(sessionId);
  for (let i = 0; i < 2; i++)
    expect((await runAutomationNow({ db, agent: fakeAgent }, "a", row.id)).sessionId).toBe(
      sessionId,
    );
  await expect(runAutomationNow({ db, agent: fakeAgent }, null, row.id)).rejects.toMatchObject({
    status: 404,
  });
  await db
    .update(schema.agentSessions)
    .set({ archived: true })
    .where(eq(schema.agentSessions.id, sessionId));
  await expect(
    updateAutomation(db, "a", row.id, { enabled: true }, fakeAgent),
  ).rejects.toMatchObject({ status: 400 });
  await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, sessionId));
  expect(
    (
      await db.select().from(schema.agentAutomations).where(eq(schema.agentAutomations.id, row.id))
    )[0],
  ).toMatchObject({ enabled: false, sessionId: null, lastSessionId: null });
  await expect(runAutomationNow({ db, agent: fakeAgent }, "a", row.id)).rejects.toMatchObject({
    status: 400,
  });
});
