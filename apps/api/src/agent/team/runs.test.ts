import { randomUUID } from "node:crypto";
import { createMockProvider, MOCK_MODEL, type StreamFn } from "@epoch/agent";
import type { Auth } from "@epoch/auth";
import {
  createDatabase,
  type DatabaseHandle,
  saveWorkspaceFile,
  schema,
  upsertInstrument,
  upsertPortfolioSnapshot,
  workspaceFiles,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app";
import type { AppDependencies } from "../../context";
import { TtlCache } from "../../lib/cache";
import type { AgentProviderRuntime } from "../provider";
import { AgentService, type AgentStreamEvent } from "../service";
import { createMockRoleRunner } from "./mock";
import type { TeamGates } from "./orchestrator";
import { DEFAULT_TEAM_DATA_CONTRACT } from "./runs";
import type { RoleRunner } from "./types";

const logger = pino({ level: "silent" });

const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};

let handle: DatabaseHandle;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await handle.db.insert(schema.users).values([
    { id: "user-a", name: "User A", email: "a@example.com" },
    { id: "user-b", name: "User B", email: "b@example.com" },
    { id: "memory-a", name: "Memory A", email: "memory-a@example.com" },
    { id: "memory-b", name: "Memory B", email: "memory-b@example.com" },
  ]);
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
        const cookies = headers.get("cookie");
        const userId = resolveUserId(cookies);
        if (!userId) return null;
        // P4 session contract: the stub users are approvers, so the human-gate
        // tests (which need `approver`+) keep exercising the gate path.
        return {
          user: { id: userId, name: userId, email: `${userId}@example.com`, role: "approver" },
        };
      },
    },
  } as unknown as Auth;
}

const approveGates: TeamGates = {
  hypothesis: () => ({ approved: true, reason: "approved in test" }),
  final: () => ({ approved: true, reason: "approved in test" }),
};

function jsonHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return headers;
}

describe("workspace lifecycle", () => {
  it("groups sessions by owner and only removes empty folders", async () => {
    const service = makeService();
    const owner = "memory-a";
    const folder = await service.folder(owner, { action: "create", name: "Reports" });
    const first = await service.createSession({ userId: owner, workspaceId: folder.id });
    const second = await service.createSession({ userId: owner });
    expect(second.workspaceId).toBeNull();
    await service.manage(second.id, owner, { action: "move", workspaceId: folder.id });
    await service.folder(owner, { action: "rename", id: folder.id, name: "Themes" });
    expect(await service.folders(owner)).toContainEqual({ id: folder.id, name: "Themes" });
    expect(await service.folders("memory-b")).toEqual([]);
    await expect(
      service.createSession({ userId: "memory-b", workspaceId: folder.id }),
    ).rejects.toMatchObject({ status: 404 });
    const branch = await service.manage(first.id, owner, { action: "branch" });
    expect(branch?.workspaceId).toBe(folder.id);
    await service.manage(first.id, owner, { action: "delete", confirm: first.id });
    await service.manage(second.id, owner, { action: "archive", archived: true });
    await service.manage(branch!.id, owner, { action: "move", workspaceId: null });
    await expect(service.folder(owner, { action: "delete", id: folder.id })).rejects.toMatchObject({
      status: 409,
    });
    await service.manage(second.id, owner, { action: "move", workspaceId: null });
    expect(await service.folder(owner, { action: "delete", id: folder.id })).toEqual({
      id: folder.id,
    });
  });
  it("retains effort on reload and resets it on model change", async () => {
    const service = new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider: { ...mockProvider(), kind: "openai" },
      routing: { enabled: true, env: { AGENT_MODEL: MOCK_MODEL.id, AGENT_FAST_MODEL: "other" } },
    });
    const { id } = await service.createSession({ userId: "memory-a" });
    await service.manage(id, "memory-a", { action: "effort", effort: "high" });
    expect((await makeService().getSession(id, "memory-a")).effort).toBe("high");
    expect(await service.manage(id, "memory-a", { action: "model", model: "other" })).toMatchObject(
      { effort: "auto", model: "other" },
    );
  });
  it("persists the selected model, isolates branches and cascades only the deleted workspace", async () => {
    const owner = "memory-a";
    const service = new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider: mockProvider(),
      routing: {
        enabled: true,
        env: { AGENT_MODEL: MOCK_MODEL.id, AGENT_DEEP_MODEL: "research-model" },
      },
    });
    const { id } = await service.createSession({ userId: owner });
    await expect(
      service.manage(id, "memory-b", { action: "rename", title: "foreign" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.manage(id, owner, { action: "model", model: "unknown" }),
    ).rejects.toMatchObject({ status: 400 });
    await service.manage(id, owner, { action: "model", model: "research-model" });
    await service.manage(id, owner, { action: "rename", title: "Research" });
    await service.prompt(id, "600519.SH", "prompt", owner);
    await service.waitForIdle(id);
    const source = await service.getSession(id, owner);
    expect(source.messages.find((m) => m.role === "assistant")).toMatchObject({
      model: "research-model",
    });
    await service.prompt(id, "保存报告", "prompt", owner);
    await service.waitForIdle(id);
    expect((await service.files(id, owner))[0]?.name).toBe("research.md");
    await saveWorkspaceFile(handle.db, id, "notes.md", "original");
    const child = await service.manage(id, owner, { action: "branch" });
    if (!child) throw new Error("Missing branch");
    expect(child).toMatchObject({ parentId: id, model: "research-model" });
    const branch = await service.getSession(child.id, owner);
    expect(branch.messages[0]?.id).not.toBe(source.messages[0]?.id);
    expect(branch.messages.map((m) => m.role)).toEqual(
      (await service.getSession(id, owner)).messages.map((m) => m.role),
    );
    await saveWorkspaceFile(handle.db, id, "notes.md", "changed");
    await service.manage(id, owner, { action: "archive", archived: true });
    await expect(service.prompt(id, "no", "prompt", owner)).rejects.toMatchObject({ status: 409 });
    await service.manage(id, owner, { action: "archive", archived: false });
    await expect(
      service.manage(id, owner, { action: "delete", confirm: child.id }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(service.files(id, "memory-b")).rejects.toMatchObject({ status: 403 });
    await service.manage(id, owner, { action: "delete", confirm: id });
    expect(await workspaceFiles(handle.db, id)).toEqual([]);
    expect((await service.files(child.id, owner))[0]).toEqual({
      name: "notes.md",
      content: "original",
    });
    await expect(service.getSession(id, owner)).rejects.toMatchObject({ status: 404 });
  });
  it("exposes compaction as a mode-controlled tool", async () => {
    const service = makeService();
    const session = await service.createSession({});
    await service.prompt(session.id, "压缩上下文", "prompt", null);
    await service.waitForIdle(session.id);
    expect((await service.getSession(session.id, null)).messages.at(-1)).toMatchObject({
      role: "toolResult",
      toolName: "compact_context",
      isError: false,
    });
    const minimal = await service.createSession({ presetId: "minimal" });
    await expect(service.compact(minimal.id, null)).rejects.toMatchObject({ status: 403 });
  });
});

describe("research tools in agent sessions", () => {
  it("advertises one bounded opening replay in the catalogue and grants it through the short-term skill", async () => {
    const agent = makeService();
    const response = await makeApp({ agent }).request("/api/v1/agent/tools");
    expect(response.status).toBe(200);
    const catalog = (await response.json()) as { tools: Array<{ name: string }> };
    const name = "replay_opening_pressure";
    expect(catalog.tools.filter((t) => t.name === name)).toMatchObject([
      {
        labelZh: "开盘承接逐笔回放",
        parameters: { properties: { symbols: { maxItems: 3 }, minutes: { default: 5 } } },
      },
    ]);
    for (const presetId of ["dragon", "minimal"]) {
      const session = await agent.createSession({ presetId, userId: "memory-a" });
      const detail = await agent.getSession(session.id, "memory-a");
      expect(detail.enabledTools.includes(name)).toBe(presetId === "dragon");
    }
  });
  it("saves a private roster and replays member handoffs and leader synthesis", async () => {
    const userId = "memory-a";
    const service = makeService();
    const privateMode = await service.createPreset(userId, {
      name: "Independent analyst",
      tools: ["__none__"],
    });
    const input = {
      name: "Test leader",
      tools: ["team_collaborate"],
      toolDefaults: {
        team_collaborate: {
          members: [
            { presetId: privateMode!.id, focus: "反例" },
            { presetId: "minimal", focus: "行情" },
          ],
          peerReview: true,
        },
      },
    };
    await expect(service.createPreset("memory-b", input)).rejects.toMatchObject({ status: 400 });
    const preset = await service.createPreset(userId, input);
    const { id } = await service.createSession({ userId, presetId: preset!.id });
    await service.prompt(id, "团队协作：核查 600519.SH", "prompt", userId);
    await service.waitForIdle(id);
    const view = await makeService().getSession(id, userId);
    expect(view.enabledTools).toEqual(["team_collaborate"]);
    expect(view.messages.find((m) => m.role === "toolResult")).toMatchObject({
      toolName: "team_collaborate",
      isError: false,
      details: {
        leader: "Test leader",
        phase: "handoff",
        members: [
          { name: "Independent analyst", status: "done" },
          { name: "极简模式", status: "done" },
        ],
      },
    });
    expect(JSON.stringify(view.messages.at(-1))).toContain("模拟协作汇总");
  });
  it("runs factor discovery and distinguishes missing evidence from zero matches", async () => {
    const service = makeService();
    const session = await service.createSession({});
    await service.prompt(
      session.id,
      "多因子筛选：A 股放量至少 1.5 倍、站上均线且当日上涨，回撤不超过10%",
      "prompt",
      null,
    );
    await service.waitForIdle(session.id);
    const { messages } = await service.getSession(session.id, null);
    expect(messages.find((m) => m.role === "toolResult")).toMatchObject({
      toolName: "discover_market",
      isError: false,
      details: {
        discovery: {
          eligible: 0,
          query: { minVolumeRatio: 1.5, aboveAverage: true, risingToday: true, maxLoss: 0.1 },
        },
      },
    });
    expect(JSON.stringify(messages.at(-1))).toContain("无法判断强弱");
    // A locally known symbol avoids the on-demand vendor path during this offline test.
    await upsertInstrument(handle.db, {
      symbol: "TEST.REVIEW",
      name: "Review",
      market: "us",
      exchange: "TEST",
      assetClass: "equity",
      currency: "USD",
      lotSize: 1,
    });
    await service.prompt(session.id, "复核量价 TEST.REVIEW", "prompt", null);
    await service.waitForIdle(session.id);
    const next = await service.getSession(session.id, null);
    expect(next.messages.filter((m) => m.role === "toolResult").map((m) => m.toolName)).toEqual([
      "discover_market",
      "get_candles",
      "get_indicators",
    ]);
  });
  it("proposes a scoped finding without writing a note", async () => {
    const service = makeService();
    const session = await service.createSession({ userId: "memory-a" });
    await service.prompt(
      session.id,
      "提炼知识：样本不能代表全市场｜覆盖表｜只统计已分类标的",
      "prompt",
      "memory-a",
    );
    await service.waitForIdle(session.id);
    const view = await service.getSession(session.id, "memory-a");
    expect(view.messages.at(-1)).toMatchObject({
      toolName: "propose_finding",
      details: {
        kind: "finding",
        body: "样本不能代表全市场",
        evidence: "覆盖表",
        scope: "只统计已分类标的",
      },
    });
    expect(await handle.db.select().from(schema.knowledgeNotes)).toHaveLength(0);
  });
  it("returns versioned business references without consulting engineering docs", async () => {
    const service = makeService();
    const session = await service.createSession({});
    await service.prompt(session.id, "查知识库：市场宽度", "prompt", null);
    await service.waitForIdle(session.id);
    const view = await service.getSession(session.id, null);
    const result = view.messages.find((message) => message.role === "toolResult");
    expect(result).toMatchObject({ toolName: "search_knowledge", isError: false });
    expect(JSON.parse(result!.content).hits[0]).toMatchObject({
      url: "/knowledge?library=business&id=business%2Fbreadth.md",
      version: expect.any(String),
    });
  });
  it("isolates same-owner sessions, branches and deletion", async () => {
    const { editMemory, memories } = await import("../memory");
    const service = makeService();
    const owner = "memory-a";
    const a = await service.createSession({ userId: owner });
    const b = await service.createSession({ userId: owner });
    const add = { action: "add" as const, note: "weekly-test" };
    const [item] = await editMemory(handle.db, owner, a.id, add);
    expect(await memories(handle.db, owner, b.id)).toHaveLength(0);
    expect(await memories(handle.db, "memory-b", a.id)).toHaveLength(0);
    const branch = await service.manage(a.id, owner, { action: "branch" });
    expect(await memories(handle.db, owner, branch!.id)).toHaveLength(0);
    expect(
      await editMemory(handle.db, owner, b.id, { action: "delete", id: item!.id }),
    ).toHaveLength(0);
    expect(await editMemory(handle.db, owner, b.id, add)).toHaveLength(1);
    await service.manage(a.id, owner, { action: "delete", confirm: a.id });
    expect(await memories(handle.db, owner, a.id)).toHaveLength(0);
    expect(await memories(handle.db, owner, b.id)).toHaveLength(1);
  });
  it("exposes the ledger only to selected modes and handles its explicit command through the engine", async () => {
    const service = makeService();
    for (const presetId of ["standard", "dragon"]) {
      const { id } = await service.createSession({ userId: "memory-a", presetId });
      await service.prompt(id, "预案账本", "prompt", "memory-a");
      await service.waitForIdle(id);
      const detail = await service.getSession(id, "memory-a");
      expect(detail.enabledTools.includes("short_term_ledger")).toBe(presetId === "dragon");
      const result = detail.messages.find((m) => m.role === "toolResult");
      if (presetId === "dragon")
        expect(result).toMatchObject({
          toolName: "short_term_ledger",
          isError: false,
          details: { status: "history", total: 0 },
        });
      else expect(result).toBeUndefined();
    }
  });
  it("keeps memory opt-in and isolated across sessions", async () => {
    const service = makeService();
    const run = async (userId: string, text: string, tools: string[]) => {
      const preset = await service.createPreset(userId, { name: randomUUID(), tools });
      if (!preset) throw new Error("Missing test preset");
      const session = await service.createSession({ userId, presetId: preset.id });
      await service.prompt(session.id, text, "prompt", userId);
      await service.waitForIdle(session.id);
      const detail = await service.getSession(session.id, userId);
      return detail.messages.find((message) => message.role === "toolResult");
    };
    const memory = ["research_memory"];
    expect(await run("memory-a", "记住：周线", [])).toBeUndefined();
    expect(await run("memory-a", "记住：周线", memory)).toMatchObject({ isError: false });
    expect((await run("memory-a", "查看记忆", memory))?.details).toMatchObject({ lines: [] });
    expect((await run("memory-b", "查看记忆", memory))?.details).toMatchObject({ lines: [] });
    await run("memory-a", "忘记：周线", memory);
    expect((await run("memory-a", "查看记忆", memory))?.details).toMatchObject({ lines: [] });
    expect((await run("memory-a", "团队审查 600519.SH", ["team_review"]))?.details).toMatchObject({
      status: "halted",
      verdict: "no_trade",
    });
  });
  it("routes market environment to local evidence, not the executable backtest or a paid tape", async () => {
    const service = makeService();
    for (const presetId of ["dragon", "minimal"]) {
      const { id } = await service.createSession({ userId: "memory-a", presetId });
      await service.prompt(
        id,
        "按当时可知比较短线环境，每段 3 日，截至 2026-01-09",
        "prompt",
        "memory-a",
      );
      await service.waitForIdle(id);
      const session = await service.getSession(id, "memory-a");
      const results = session.messages.filter((m) => m.role === "toolResult");
      if (presetId === "dragon")
        expect(results).toMatchObject([
          {
            toolName: "review_market_regime",
            isError: false,
            details: { shift: null, config: { end: "2026-01-09", window: 3, timing: "as_known" } },
          },
        ]);
      else expect(results).toHaveLength(0);
    }
  });
  it("routes a relay hypothesis through the enabled short-term skill without requesting a ticker or writing a trial", async () => {
    const service = makeService();
    for (const presetId of ["dragon", "minimal"]) {
      const { id } = await service.createSession({ userId: "memory-a", presetId });
      await service.prompt(
        id,
        "昨日强股接力有优势吗？按当时可知验证 24 个交易日，截至 2026-01-09",
        "prompt",
        "memory-a",
      );
      await service.waitForIdle(id);
      const session = await service.getSession(id, "memory-a");
      const results = session.messages.filter((m) => m.role === "toolResult");
      if (presetId === "dragon")
        expect(results).toMatchObject([
          {
            toolName: "backtest_relay",
            isError: false,
            details: {
              pointInTime: false,
              status: "insufficient_data",
              config: { sessions: 24, timing: "as_known", end: "2026-01-09" },
            },
          },
        ]);
      else expect(results).toHaveLength(0);
    }
  });
  it("clarifies before acting and carries periods into the answer", async () => {
    const service = makeService();
    const session = await service.createSession({});
    for (const prompt of ["回测 10/30", "600519.SH"]) {
      await service.prompt(session.id, prompt, "prompt", null);
      await service.waitForIdle(session.id);
    }
    const view = await service.getSession(session.id, null);
    const calls = view.messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.filter((part) => part.type === "toolCall")
        : [],
    );
    expect(calls.map((call) => call.name)).toEqual(["ask_user", "run_backtest"]);
    expect(calls[1]?.arguments).toMatchObject({ symbol: "600519.SH", fast: 10, slow: 30 });
  });
  it("rejects unknown tools on edit and never treats explicit none as all", async () => {
    const service = makeService();
    const preset = await service.createPreset("memory-a", {
      name: "No tools",
      tools: ["__none__"],
    });
    if (!preset) throw new Error("Missing test preset");
    await expect(
      service.updatePreset("memory-a", preset.id, { tools: ["bad"] }),
    ).rejects.toMatchObject({ code: "INVALID_TOOL" });
    const session = await service.createSession({ userId: "memory-a", presetId: preset.id });
    await service.prompt(session.id, "600519.SH", "prompt", "memory-a");
    await service.waitForIdle(session.id);
    expect(
      (await service.getSession(session.id, "memory-a")).messages.some(
        (m) => m.role === "toolResult",
      ),
    ).toBe(false);
  });
});

describe("agent authentication", () => {
  it("returns 401 when auth is enabled and no session exists", async () => {
    const app = makeApp({ auth: stubAuth(() => null), agent: makeService() });

    const created = await app.request("/api/v1/agent/sessions", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(401);
    expect(((await created.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");

    const prompted = await app.request(`/api/v1/agent/sessions/${randomUUID()}/messages`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ text: "Analyze AAPL", mode: "prompt" }),
    });
    expect(prompted.status).toBe(401);

    const events = await app.request(`/api/v1/agent/sessions/${randomUUID()}/events`);
    expect(events.status).toBe(401);

    const team = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ question: "Does the SMA crossover predict returns?" }),
    });
    expect(team.status).toBe(401);
  });

  it("keeps the anonymous demo when auth is disabled", async () => {
    const service = makeService();
    const app = makeApp({ agent: service });

    const created = await app.request("/api/v1/agent/sessions", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };

    const prompted = await app.request(`/api/v1/agent/sessions/${session.id}/messages`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ text: "Analyze AAPL", mode: "prompt" }),
    });
    expect(prompted.status).toBe(202);
    await service.waitForIdle(session.id);

    const detail = await app.request(`/api/v1/agent/sessions/${session.id}`);
    expect(detail.status).toBe(200);
  });

  it("isolates sessions by user id", async () => {
    const auth = stubAuth((cookie) =>
      cookie === "session=user-a" ? "user-a" : cookie === "session=user-b" ? "user-b" : null,
    );
    const app = makeApp({ auth, agent: makeService() });

    const created = await app.request("/api/v1/agent/sessions", {
      method: "POST",
      headers: jsonHeaders("session=user-a"),
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };

    const asOwner = await app.request(`/api/v1/agent/sessions/${session.id}`, {
      headers: { cookie: "session=user-a" },
    });
    expect(asOwner.status).toBe(200);

    const asOther = await app.request(`/api/v1/agent/sessions/${session.id}`, {
      headers: { cookie: "session=user-b" },
    });
    expect(asOther.status).toBe(403);

    const list = await app.request("/api/v1/agent/sessions", {
      headers: { cookie: "session=user-b" },
    });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { sessions: unknown[] }).sessions).toEqual([]);
  });
});

describe("POST /api/v1/agent/team/runs", () => {
  it("returns 503 with a configuration hint when no provider is wired", async () => {
    const app = makeApp({});
    const response = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ question: "Does the SMA crossover predict returns?" }),
    });

    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("AGENT_DISABLED");
    expect(body.error.message).toContain("AGENT_PROVIDER");
  });

  it("refuses to run the demo team as research in production", async () => {
    const app = makeApp({ agent: makeService({ team: { gates: approveGates } }) });
    vi.stubEnv("NODE_ENV", "production");
    try {
      const response = await app.request("/api/v1/agent/team/runs", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ question: "Does the SMA crossover predict returns?" }),
      });
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("AGENT_TEAM_NOT_CONFIGURED");
      expect(body.error.message).toContain("AGENT_PROVIDER=openai");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("validates the request body", async () => {
    const app = makeApp({ agent: makeService() });

    const empty = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ question: "   " }),
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: { code: string } }).error.code).toBe(
      "VALIDATION_ERROR",
    );

    const badHypothesis = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ question: "Does it work?", hypothesisId: "not-a-uuid" }),
    });
    expect(badHypothesis.status).toBe(400);
  });

  it("documents the team run endpoint in the OpenAPI document", () => {
    const app = makeApp({ agent: makeService() });
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/agent/team/runs");
  });

  it("runs the mock team runner end-to-end and returns the run id", async () => {
    const app = makeApp({ agent: makeService({ team: { gates: approveGates } }) });
    const response = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        question: "Does a 20/50 SMA crossover predict positive next-day returns?",
        hypothesisId: randomUUID(),
      }),
    });

    expect(response.status).toBe(200);
    const { run } = (await response.json()) as {
      run: {
        runId: string;
        status: string;
        verdict: string;
        result: {
          reason: string;
          roleCalls: number;
          stage: string;
          hypothesis: { economicClaim: string } | null;
          strategy: { dataContractId: string } | null;
          gates: Array<{ gate: string; approved: boolean }>;
        };
      };
    };

    expect(run.runId).toBeTruthy();
    expect(run.status).toBe("completed");
    expect(run.result.stage).toBe("aggregation");
    expect(run.result.roleCalls).toBe(6);
    expect(run.result.hypothesis?.economicClaim).toContain("SMA crossover");
    expect(run.result.strategy?.dataContractId).toBe(DEFAULT_TEAM_DATA_CONTRACT.id);
    expect(run.result.gates.map((gate) => gate.gate)).toEqual(["hypothesis", "final"]);
    expect(run.result.gates.every((gate) => gate.approved)).toBe(true);
    // The demo runner reports that no real backtest ran, so aggregation must
    // fail closed instead of pretending the synthetic artifacts are tradeable.
    expect(run.verdict).toBe("no_trade");
    expect(run.result.reason).toContain("不交易");
  });

  it("fails closed with a halt when no human gate is configured", async () => {
    const app = makeApp({ agent: makeService() });
    const response = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ question: "Does the SMA crossover predict returns?" }),
    });

    expect(response.status).toBe(200);
    const { run } = (await response.json()) as {
      run: {
        status: string;
        verdict: string;
        result: {
          stage: string;
          roleCalls: number;
          gates: Array<{ approved: boolean }>;
        };
      };
    };
    expect(run.status).toBe("halted");
    expect(run.verdict).toBe("no_trade");
    expect(run.result.stage).toBe("hypothesis_gate");
    expect(run.result.roleCalls).toBe(1);
    expect(run.result.gates[0]?.approved).toBe(false);
  });

  it("wires a real provider through the production agent role runner", async () => {
    const hypothesis = {
      economicClaim:
        "When the 20-day SMA crosses above the 50-day SMA, next-day returns are positive.",
      dependentVariable: "next-day close-to-close return",
      predictors: ["sma20", "sma50"],
      sample: { universe: "600519.SH", start: "2018-01-01", end: "2025-12-31", frequency: "1d" },
      nullHypothesis: "The crossover has no edge after costs.",
      falsificationTest: "Walk-forward folds; reject if out-of-sample Sharpe <= 0.",
    };
    const strategy = {
      name: "SMA 20/50 long-only",
      thesis: "Trend continuation after a golden cross.",
      entryRules: ["SMA20 > SMA50 and close > SMA20"],
      exitRules: ["Close < SMA20"],
      parameters: { fast: 20, slow: 50 },
      dataContractId: DEFAULT_TEAM_DATA_CONTRACT.id,
      riskControls: ["Long only"],
    };
    const replication = {
      roundTripResult: { bars: 1_900, trades: 42, sharpe: 0.71, notes: "scripted" },
      reproduced: true,
      consistentWithImplementer: true,
      evidenceSufficient: true,
      refutations: [],
    };
    const factCheck = {
      verified: true,
      issues: [],
      missingEvidence: [],
    };
    const portfolio = {
      decision: "include",
      weight: 0.05,
      rationale: "Inside the single-name limit at a small weight.",
      riskFlags: [],
    };

    // The production runner detects the role from its system prompt, exactly
    // like a provider would; no network is involved.
    const streamFn: StreamFn = async function* (request) {
      const system = request.messages[0]?.role === "system" ? request.messages[0].content : "";
      const outputs: Record<string, unknown> = {
        PROPOSER: hypothesis,
        IMPLEMENTER: strategy,
        CRITIC: [],
        REPLICATOR: replication,
        "FACT-CHECKER": factCheck,
        "PORTFOLIO MANAGER": portfolio,
      };
      const role = [
        "PROPOSER",
        "IMPLEMENTER",
        "CRITIC",
        "REPLICATOR",
        "FACT-CHECKER",
        "PORTFOLIO MANAGER",
      ].find((name) => system.includes(name));
      if (!role) throw new Error("unknown role system prompt");
      yield { type: "text_delta", delta: JSON.stringify(outputs[role]) };
      yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
    };

    const provider: AgentProviderRuntime = {
      kind: "openai",
      label: "scripted",
      model: {
        provider: "openai",
        id: "scripted",
        label: "scripted",
        contextWindow: 8_000,
        maxTokens: 1_000,
      },
      streamFn,
      summarize: async () => "summary",
    };
    const service = new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider,
      maxTurns: 1,
      autoCompact: false,
      team: { gates: approveGates },
    });
    const app = makeApp({ agent: service });

    const response = await app.request("/api/v1/agent/team/runs", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ question: "Does the SMA crossover predict returns?" }),
    });

    expect(response.status).toBe(200);
    const { run } = (await response.json()) as {
      run: { status: string; verdict: string; runId: string; result: { roleCalls: number } };
    };
    expect(run.runId).toBeTruthy();
    expect(run.status).toBe("completed");
    expect(run.verdict).toBe("pass");
    expect(run.result.roleCalls).toBe(6);
  });
});

describe("agent event stream sequencing", () => {
  it("streams strictly increasing seq after the snapshot and ends with agent_end", async () => {
    let release = () => {};
    let markStarted = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    let calls = 0;
    const streamFn: StreamFn = async function* (_request) {
      calls += 1;
      yield { type: "text_delta", delta: "partial analysis" };
      if (calls === 1) {
        markStarted();
        await blocked;
      }
      yield { type: "done", stopReason: "stop", usage: { input: 1, output: 1 } };
    };
    const provider: AgentProviderRuntime = {
      kind: "mock",
      label: "Test",
      model: MOCK_MODEL,
      streamFn,
      summarize: async () => "summary",
    };
    const service = new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider,
      maxTurns: 2,
      autoCompact: false,
    });

    const session = await service.createSession({ userId: null, title: "seq ordering" });
    await service.prompt(session.id, "Analyze AAPL", "prompt", null);
    await started;

    // Subscribe mid-run: the snapshot is captured together with the listener,
    // so every event that follows has a strictly greater seq.
    const events: AgentStreamEvent[] = [];
    const { snapshot, unsubscribe } = await service.subscribeWithSnapshot(
      session.id,
      null,
      (envelope) => {
        events.push(envelope);
      },
    );
    expect(snapshot.session.running).toBe(true);
    expect(snapshot.streaming?.content).toEqual([{ type: "text", text: "partial analysis" }]);
    expect(snapshot.liveRuns).toEqual({});
    expect(snapshot.messages.some((message) => message.role === "user")).toBe(true);

    release();
    await service.waitForIdle(session.id);
    unsubscribe();

    expect(events.length).toBeGreaterThan(0);
    for (let index = 1; index < events.length; index += 1) {
      expect(events[index]!.seq).toBeGreaterThan(events[index - 1]!.seq);
    }
    for (const envelope of events) {
      expect(envelope.seq).toBeGreaterThan(snapshot.seq);
    }

    const endIndex = events.length - 1;
    expect(events[endIndex]?.event.type).toBe("agent_end");
    const lastMessageEnd = events.findLastIndex((item) => item.event.type === "message_end");
    expect(lastMessageEnd).toBeGreaterThanOrEqual(0);
    expect(lastMessageEnd).toBeLessThan(endIndex);

    const end = events[endIndex]?.event;
    if (end?.type === "agent_end") {
      // The fix: agent_end carries the transcript instead of dropping messages.
      expect(end.messages.length).toBeGreaterThan(0);
    }
  });

  it("opens the SSE stream with a snapshot frame carrying seq", async () => {
    const service = makeService();
    const app = makeApp({ agent: service });
    const session = await service.createSession({ userId: null, title: "sse snapshot" });

    const response = await app.request(`/api/v1/agent/sessions/${session.id}/events`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body?.getReader();
    expect(reader).toBeTruthy();
    const { value } = await reader!.read();
    const chunk = new TextDecoder().decode(value);
    expect(chunk).toContain("event: snapshot");

    const dataLine = chunk.split("\n").find((line) => line.startsWith("data: "));
    expect(dataLine).toBeTruthy();
    const payload = JSON.parse(dataLine!.slice("data: ".length)) as {
      seq: number;
      session: { id: string; running: boolean };
      messages: unknown[];
    };
    expect(payload.seq).toBeGreaterThanOrEqual(0);
    expect(payload.session.id).toBe(session.id);
    expect(payload.session.running).toBe(false);
    expect(Array.isArray(payload.messages)).toBe(true);

    await reader!.cancel();
  });
});

describe("team portfolio wiring", () => {
  /**
   * Wraps the deterministic mock team runner and records the exact
   * `existingPortfolio` the portfolioManager was given, so the default
   * DB-backed provider is exercised without exposing role internals.
   */
  function capturingRunner(): { runner: RoleRunner; seen: () => unknown } {
    let portfolioInput: unknown = "not-called";
    const base = createMockRoleRunner();
    const runner: RoleRunner = async (role, prompt, context) => {
      if (role === "portfolioManager") portfolioInput = context.input.existingPortfolio;
      return base(role, prompt, context);
    };
    return { runner, seen: () => portfolioInput };
  }

  function makeTeamService(runner: RoleRunner): AgentService {
    return new AgentService({
      db: handle.db,
      cache: new TtlCache(),
      logger,
      provider: mockProvider(),
      maxTurns: 2,
      autoCompact: false,
      team: { gates: approveGates, runner },
    });
  }

  it("hands the portfolioManager null when the store has no snapshot", async () => {
    const { runner, seen } = capturingRunner();
    const result = await makeTeamService(runner).runTeam({ question: "Does it work?" });

    expect(result.status).toBe("completed");
    expect(result.roleCalls).toBe(6);
    // No fabricated empty book: the role must park/reject or omit the weight.
    expect(seen()).toBeNull();
  });

  it("feeds the latest stored snapshot to the portfolioManager", async () => {
    await upsertPortfolioSnapshot(handle.db, {
      asOf: "2026-08-31",
      nav: 1_200_000,
      cash: 120_000,
      positions: [
        { symbol: "600519.SH", weight: 0.4, shares: 200, marketValue: 480_000 },
        { symbol: "300750.SZ", weight: 0.5 },
      ],
      note: "August close",
    });
    const { runner, seen } = capturingRunner();
    await makeTeamService(runner).runTeam({ question: "Does it work?" });

    // Only the state of the book crosses the role boundary — no id, note or
    // timestamp the portfolioManager has no business reasoning about.
    expect(seen()).toEqual({
      asOf: "2026-08-31",
      nav: 1_200_000,
      positions: [
        { symbol: "600519.SH", weight: 0.4, shares: 200, marketValue: 480_000 },
        { symbol: "300750.SZ", weight: 0.5 },
      ],
    });
  });

  it("uses the snapshot named by portfolioSnapshotId instead of the latest", async () => {
    const older = await upsertPortfolioSnapshot(handle.db, {
      asOf: "2030-01-01",
      name: "pinned",
      nav: 500_000,
      positions: [{ symbol: "000001.SH", weight: 0.8 }],
    });
    await upsertPortfolioSnapshot(handle.db, {
      asOf: "2030-01-02",
      name: "pinned",
      nav: 510_000,
      positions: [{ symbol: "000001.SH", weight: 0.85 }],
    });

    const { runner, seen } = capturingRunner();
    await makeTeamService(runner).runTeam({
      question: "Does it work?",
      portfolioSnapshotId: older.snapshot.id,
    });

    expect(seen()).toEqual({
      asOf: "2030-01-01",
      nav: 500_000,
      positions: [{ symbol: "000001.SH", weight: 0.8 }],
    });
  });
});
