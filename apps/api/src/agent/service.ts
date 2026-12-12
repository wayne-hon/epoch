import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  AgentMessageSchema,
  type AgentTool,
} from "@epoch/agent";
import { DEMO_UNIVERSE } from "@epoch/core";
import type { AgentSessionRecord } from "@epoch/db";
import {
  appendAgentMessage,
  appendUsageEvent,
  countToolUsage,
  createAgentPreset,
  createAgentSession,
  type Db,
  deleteAgentPreset,
  deleteAgentSession,
  findAgentSession,
  listAgentMessages,
  listAgentSessions,
  listUsageEvents,
  recordAgentCompaction,
  replaceAgentMessages,
  sumUsage,
  touchAgentSession,
  updateAgentPreset,
} from "@epoch/db";
import type { Logger } from "pino";
import { z } from "zod";
import type { TtlCache } from "../lib/cache";
import { HttpError } from "../lib/errors";
import {
  type AgentBudgetView,
  estimateMessageTokens,
  TokenBudget,
  tokensUsedFromMessages,
} from "./budget";
import {
  AVAILABLE_MCP_SERVERS,
  applyToolDefaults,
  BUILTIN_MCP_SERVERS,
  BUILTIN_SKILLS,
  BUILTIN_TOOL_NAMES,
  knownMcpServerIds,
  knownSkillIds,
  listPresetViews,
  resolveAgentPreset,
  skillPromptFor,
  toolsForPreset,
} from "./presets";
import { buildSystemPrompt } from "./prompt";
import type { AgentProviderRuntime } from "./provider";
import { type ModelRoutingConfig, modelRoutingFromEnv } from "./router";
import {
  createAgentRoleRunner,
  createMockRoleRunner,
  createPortfolioProviderFromDb,
  type FrozenDataContract,
  type PortfolioProvider,
  type RoleRunner,
  type TeamGates,
  type TeamRunInput,
  type TeamRunResult,
  TeamRunService,
} from "./team";
import { createEpochTools } from "./tools";
import {
  type AgentUsageReport,
  type AgentUsageSession,
  type AgentUsageTotals,
  emptyUsageReport,
  replayMessageUsage,
  toUsageEventView,
} from "./usage";

export type {
  AgentUsageByRole,
  AgentUsageEventView,
  AgentUsageReport,
  AgentUsageSession,
  AgentUsageTotals,
} from "./usage";

/** Configuration for the multi-agent research team exposed over HTTP. */
export interface AgentTeamOptions {
  /** Human gates. Omitted gates deny by default (fail-closed). */
  gates?: Partial<TeamGates>;
  /** Immutable dataset contract shared by the roles that need data. */
  dataContract?: FrozenDataContract;
  /** Deterministic run ids for tests; defaults to a UUID. */
  createRunId?: () => string;
  /**
   * Explicit model boundary. Defaults to the production agent runner for a
   * real provider and to a deterministic scripted runner for the demo provider.
   */
  runner?: RoleRunner;
  /**
   * Resolves the portfolio passed to the portfolioManager. Defaults to the
   * latest stored portfolio snapshot; inject a fake in tests.
   */
  portfolioProvider?: PortfolioProvider;
}

export interface AgentServiceOptions {
  db: Db;
  cache: TtlCache;
  logger: Logger;
  provider: AgentProviderRuntime;
  maxTurns?: number;
  autoCompact?: boolean;
  defaultMarket?: string;
  /**
   * Per-session token budget (`AGENT_TOKEN_BUDGET`). 0 or omitted means
   * unlimited; the budget is a spend guard for paid providers.
   */
  tokenBudget?: number;
  /**
   * Model routing (`AGENT_MODEL_ROUTING`). Defaults to the process environment:
   * routing is off unless an operator explicitly turns it on.
   */
  routing?: ModelRoutingConfig;
  team?: AgentTeamOptions;
}

/** Default number of sessions an aggregated usage report covers. */
export const AGENT_USAGE_DEFAULT_LIMIT = 20;
/** Hard cap on sessions per usage report; keeps one GET from scanning forever. */
export const AGENT_USAGE_MAX_LIMIT = 100;
/**
 * Number of recent role-attributed events returned with a usage report.
 *
 * Fixed rather than derived from `limit`: `limit` bounds the session replay
 * (which needs a per-session transcript read), while the event list is a cheap
 * indexed read of the ledger and should stay available even when the caller
 * narrows the session page to one.
 */
export const AGENT_USAGE_EVENTS_LIMIT = 20;

/** One session's replay plus the split the aggregate totals need. */
interface SessionUsageEntry {
  session: AgentUsageSession;
  /** Provider-reported tokens inside `session.used`. */
  real: number;
  /** Re-derived estimate inside `session.used`. */
  estimatedTokens: number;
}

export interface AgentSessionView {
  id: string;
  title: string;
  model: string;
  provider: string;
  presetId: string | null;
  createdAt: string;
  updatedAt: string;
  running: boolean;
  messages: AgentMessage[];
  /** Session token spend; `limit: 0` / `remaining: null` means unlimited. */
  budget: AgentBudgetView;
}

export type PromptMode = "prompt" | "steer" | "followUp";

/** One agent event plus a strictly monotonic per-session sequence number. */
export interface AgentStreamEvent {
  seq: number;
  event: AgentEvent;
}

export type AgentStreamListener = (event: AgentStreamEvent) => void | Promise<void>;

/** Session state captured atomically with a subscription. */
export interface AgentSessionSnapshot {
  session: AgentSessionView;
  messages: AgentMessage[];
  /** Sequence of the last event reflected in the snapshot; later events are > seq. */
  seq: number;
}

interface Runtime {
  session: AgentSessionRecord;
  agent: Agent;
  /** Per-session token spend guard, kept alongside the runtime. */
  budget: TokenBudget;
  subscribers: Set<AgentStreamListener>;
  /** Monotonic event counter. Reset when the runtime is evicted and reloaded. */
  eventSeq: number;
  /**
   * True once `agent_end` was received for the current run. The agent keeps
   * `isStreaming` true until its `run()` finally block, so a snapshot taken
   * while the `agent_end` handler persists could otherwise report `running`
   * for an already-finished run.
   */
  endSeen: boolean;
}

/**
 * Owns agent runtimes and their persistence.
 *
 * One runtime is kept per session. The runtime is created lazily from stored
 * messages, so an API restart resumes a session without replaying it.
 */
export class AgentService {
  private readonly db: Db;
  private readonly cache: TtlCache;
  private readonly logger: Logger;
  private readonly provider: AgentProviderRuntime;
  private readonly maxTurns: number;
  private readonly autoCompact: boolean;
  private readonly defaultMarket: string;
  private readonly tokenBudgetLimit: number;
  private readonly routing: ModelRoutingConfig;
  private readonly teamRuns: TeamRunService;

  private readonly runtimes = new Map<string, Runtime>();
  private readonly loading = new Map<string, Promise<Runtime>>();
  /**
   * Budgets outlive a runtime eviction so a session's spend is not forgotten
   * while the process is still up. Rebuilt from persisted usage on a cold start.
   */
  private readonly budgets = new Map<string, TokenBudget>();
  private readonly maxRuntimes = 100;

  constructor(options: AgentServiceOptions) {
    this.db = options.db;
    this.cache = options.cache;
    this.logger = options.logger;
    this.provider = options.provider;
    this.maxTurns = options.maxTurns ?? 8;
    this.autoCompact = options.autoCompact ?? true;
    this.defaultMarket = options.defaultMarket ?? "cn";
    this.tokenBudgetLimit = Math.max(0, Math.floor(options.tokenBudget ?? 0));

    // Routing defaults to the process environment. The default model is the one
    // the provider actually runs (the mock provider has its own id, and a real
    // provider already resolved AGENT_MODEL), so "routing off" is exactly
    // today's behaviour even when AGENT_MODEL is unset.
    const routing = options.routing ?? modelRoutingFromEnv(process.env, this.provider.model.id);
    this.routing = {
      enabled: routing.enabled,
      env: { ...routing.env, AGENT_MODEL: this.provider.model.id },
    };

    // The demo provider cannot produce the team's JSON artifacts, so it uses a
    // deterministic scripted runner that reports insufficient evidence (and
    // therefore fails closed with "no_trade"). A real provider goes through the
    // production runner, one fresh agent per role; the runner resolves the
    // role's model from the routing switch and reports each decision for audit.
    const teamRunner =
      options.team?.runner ??
      (this.provider.kind === "mock"
        ? createMockRoleRunner()
        : createAgentRoleRunner({
            model: this.provider.model,
            streamFn: this.provider.streamFn,
            routing: this.routing,
            onRoleCall: (call) => {
              this.logger.info(
                { ...call, routing: this.routing.enabled ? "on" : "off" },
                "team role call",
              );
            },
          }));
    this.teamRuns = new TeamRunService({
      runner: teamRunner,
      gates: options.team?.gates,
      dataContract: options.team?.dataContract,
      // The team runs against real portfolio evidence by default: the latest
      // snapshot in the store. No snapshot means `existingPortfolio: null`, so
      // the portfolioManager cannot size a candidate on fabricated data.
      portfolioProvider: options.team?.portfolioProvider ?? createPortfolioProviderFromDb(this.db),
      createRunId: options.team?.createRunId,
      // Per-role spend is written to the usage ledger with the run id: a team
      // run has no session, so `runId` is the only attribution key it has. A
      // failed insert only warns — accounting never fails a research run.
      onUsage: async (event) => {
        try {
          await appendUsageEvent(this.db, {
            runId: event.runId,
            role: event.role,
            model: event.model,
            tokens: event.tokens,
            estimated: event.estimated,
            task: event.task,
          });
        } catch (error) {
          this.logger.warn(
            { error, runId: event.runId, role: event.role },
            "failed to record team usage event",
          );
        }
      },
    });
  }

  get modelLabel(): string {
    return this.provider.label;
  }

  get providerKind(): "mock" | "openai" {
    return this.provider.kind;
  }

  async createSession(
    input: { userId?: string | null; title?: string; presetId?: string | null } = {},
  ) {
    const userId = input.userId ?? null;
    const requested = input.presetId ?? null;
    let presetId: string | null = null;
    let presetView: { model?: string | null } | null = null;
    if (requested !== null) {
      const presets = await listPresetViews(this.db, userId);
      const preset = presets.find((candidate) => candidate.id === requested);
      if (preset === undefined) throw new HttpError(400, "INVALID_PRESET", "Unknown agent preset");
      presetId = preset.id;
      presetView = preset;
    }
    const session = await createAgentSession(this.db, {
      userId,
      title: input.title,
      model: presetView?.model ?? this.provider.model.id,
      provider: this.provider.model.provider,
      presetId,
    });
    // Initialized here so spend is tracked from the first prompt, including
    // sessions whose transcript is still empty.
    this.budgets.set(session.id, new TokenBudget(this.tokenBudgetLimit));
    return session;
  }

  async listSessions(userId: string | null) {
    if (!userId) return [];
    return listAgentSessions(this.db, userId);
  }

  async listPresets(userId: string | null) {
    return listPresetViews(this.db, userId);
  }

  async createPreset(
    userId: string | null,
    input: {
      name: string;
      description?: string;
      systemPrompt?: string;
      model?: string | null;
      tools?: string[];
      skills?: string[];
      mcpServers?: string[];
      toolDefaults?: Record<string, Record<string, unknown>>;
    },
  ) {
    if (!userId) throw new HttpError(401, "UNAUTHORIZED", "Sign in to create presets");
    const unknown = (input.tools ?? []).filter(
      (name) => !BUILTIN_TOOL_NAMES.includes(name as (typeof BUILTIN_TOOL_NAMES)[number]),
    );
    if (unknown.length > 0) {
      throw new HttpError(400, "INVALID_TOOL", `Unknown tools: ${unknown.join(", ")}`);
    }
    const unknownSkills = (input.skills ?? []).filter((id) => !knownSkillIds().includes(id));
    if (unknownSkills.length > 0) {
      throw new HttpError(400, "INVALID_SKILL", `Unknown skills: ${unknownSkills.join(", ")}`);
    }
    const unknownMcp = (input.mcpServers ?? []).filter((id) => !knownMcpServerIds().includes(id));
    if (unknownMcp.length > 0) {
      throw new HttpError(400, "INVALID_MCP", `Unknown MCP servers: ${unknownMcp.join(", ")}`);
    }
    return createAgentPreset(this.db, { userId, ...input });
  }

  async updatePreset(
    userId: string | null,
    id: string,
    patch: {
      name?: string;
      description?: string;
      systemPrompt?: string;
      model?: string | null;
      tools?: string[];
      skills?: string[];
      mcpServers?: string[];
      toolDefaults?: Record<string, Record<string, unknown>>;
    },
  ) {
    if (!userId) throw new HttpError(401, "UNAUTHORIZED", "Sign in to edit presets");
    const unknownSkills = (patch.skills ?? []).filter(
      (skillId) => !knownSkillIds().includes(skillId),
    );
    if (unknownSkills.length > 0) {
      throw new HttpError(400, "INVALID_SKILL", `Unknown skills: ${unknownSkills.join(", ")}`);
    }
    const unknownMcp = (patch.mcpServers ?? []).filter(
      (serverId) => !knownMcpServerIds().includes(serverId),
    );
    if (unknownMcp.length > 0) {
      throw new HttpError(400, "INVALID_MCP", `Unknown MCP servers: ${unknownMcp.join(", ")}`);
    }
    const row = await updateAgentPreset(this.db, id, userId, patch);
    if (row === null) throw new HttpError(404, "NOT_FOUND", "Preset not found");
    return row;
  }

  async deletePreset(userId: string | null, id: string) {
    if (!userId) throw new HttpError(401, "UNAUTHORIZED", "Sign in to delete presets");
    const removed = await deleteAgentPreset(this.db, id, userId);
    if (!removed) throw new HttpError(404, "NOT_FOUND", "Preset not found");
  }

  /** Catalogs for the preset editor: tools, SKILL modules and MCP tool groups. */
  async toolCatalog() {
    const usage = await countToolUsage(this.db);
    return {
      tools: createEpochTools({ db: this.db, cache: this.cache }).map((tool) => ({
        name: tool.name,
        label: tool.label,
        labelZh: tool.labelZh ?? tool.label,
        description: tool.description,
        descriptionZh: tool.descriptionZh ?? tool.description,
        parameters: z.toJSONSchema(tool.parameters),
        usage: usage[tool.name] ?? 0,
      })),
      skills: BUILTIN_SKILLS.map((skill) => ({
        id: skill.id,
        name: skill.name,
        nameEn: skill.nameEn,
        description: skill.description,
        descriptionEn: skill.descriptionEn,
      })),
      mcpServers: BUILTIN_MCP_SERVERS.map((server) => ({
        id: server.id,
        name: server.name,
        nameEn: server.nameEn,
        description: server.description,
        descriptionEn: server.descriptionEn,
        tools: [...server.tools],
      })),
      discover: AVAILABLE_MCP_SERVERS.map((server) => ({ ...server })),
    };
  }

  /**
   * Effective model-routing configuration.
   *
   * Exposed for boot logs and tests. The team runner reads this object; the
   * provider summarizer resolves from the same `AGENT_MODEL_ROUTING` switch and
   * tier env, so one switch governs every routed call.
   */
  get modelRouting(): {
    enabled: boolean;
    defaultModel: string;
    fastModel: string | null;
    deepModel: string | null;
  } {
    return {
      enabled: this.routing.enabled,
      defaultModel: this.routing.env.AGENT_MODEL,
      fastModel: this.routing.env.AGENT_FAST_MODEL ?? null,
      deepModel: this.routing.env.AGENT_DEEP_MODEL ?? null,
    };
  }

  /**
   * Token usage per session plus role attribution, and the newest usage events.
   *
   * `sessions` / `totals` are rebuilt from persisted messages exactly as before
   * (backward compatible). `byRole` / `events` come from `agent_usage_events`:
   * one row per billable call, so team role calls are attributable even though a
   * team run has no chat session. Both views honour the same scope:
   * `sessionId` narrows to one session (same 404/403 rules as `getSession`);
   * without it the report covers the caller's spend — their chat sessions and
   * the team runs they own — capped at `limit` sessions for the replay.
   *
   * The live runtime is never loaded: a usage GET must not create an agent just
   * to answer.
   */
  async usage(
    userId: string | null,
    input: { sessionId?: string; limit?: number } = {},
  ): Promise<AgentUsageReport> {
    const limit = clampUsageLimit(input.limit);
    if (input.sessionId) {
      const session = await this.requireSession(input.sessionId, userId);
      const entry = await this.usageForSession(session);
      return this.usageReport([entry], { sessionId: session.id });
    }
    if (!userId) return emptyUsageReport();
    const sessions = await listAgentSessions(this.db, userId, limit);
    const entries = await Promise.all(sessions.map((session) => this.usageForSession(session)));
    return this.usageReport(entries, { userId });
  }

  /**
   * Builds the report: transcript replay for sessions, ledger reads for roles.
   *
   * Both ledger queries run together and are scoped identically, so `byRole`
   * and `events` can never describe different populations. A ledger read failure
   * propagates: unlike a write, a misleading report would be worse than an
   * error, because the numbers are used to allocate cost.
   */
  private async usageReport(
    sessions: readonly SessionUsageEntry[],
    scope: { sessionId?: string; userId?: string },
  ): Promise<AgentUsageReport> {
    const [summary, events] = await Promise.all([
      sumUsage(this.db, scope),
      listUsageEvents(this.db, { ...scope, limit: AGENT_USAGE_EVENTS_LIMIT }),
    ]);
    return {
      sessions: sessions.map((entry) => entry.session),
      totals: usageTotals(sessions),
      byRole: summary.byRole,
      events: events.map(toUsageEventView),
    };
  }

  private async usageForSession(session: AgentSessionRecord): Promise<SessionUsageEntry> {
    const messages = await listAgentMessages(this.db, session.id);
    const replay = replayMessageUsage(messages);
    return {
      session: {
        id: session.id,
        title: session.title,
        model: session.model,
        used: replay.used,
        estimated: replay.estimated,
        updatedAt: session.updatedAt,
      },
      real: replay.real,
      estimatedTokens: replay.estimatedTokens,
    };
  }

  async getSession(sessionId: string, userId: string | null): Promise<AgentSessionView> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = await this.ensureRuntime(session);
    return this.toView(runtime);
  }

  async prompt(
    sessionId: string,
    text: string,
    mode: PromptMode,
    userId: string | null,
  ): Promise<{ accepted: true; mode: PromptMode }> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = await this.ensureRuntime(session);
    // Spend guard: reject before accepting work, so a budget-exhausted session
    // does not half-start a run (or queue a steer onto a refused conversation).
    runtime.budget.assertAvailable();
    const running = runtime.agent.state.isStreaming;

    if (mode === "prompt") {
      if (running) {
        throw new HttpError(
          409,
          "AGENT_BUSY",
          "The agent is already running. Send a steering message or wait.",
        );
      }
      void runtime.agent.prompt(text).catch((error: unknown) => {
        this.logger.error({ error, sessionId }, "agent run failed");
      });
      return { accepted: true, mode };
    }

    if (!running) {
      throw new HttpError(409, "AGENT_IDLE", "The agent is not running; send a prompt instead.");
    }

    if (mode === "steer") runtime.agent.steer(text);
    else runtime.agent.followUp(text);
    return { accepted: true, mode };
  }

  async abort(sessionId: string, userId: string | null): Promise<void> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = this.runtimes.get(session.id);
    if (!runtime) return;
    runtime.agent.abort();
    await runtime.agent.waitForIdle();
  }

  async compact(
    sessionId: string,
    userId: string | null,
  ): Promise<{ summary: string; tokensBefore: number } | null> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = await this.ensureRuntime(session);
    if (runtime.agent.state.isStreaming) {
      throw new HttpError(409, "AGENT_BUSY", "Cannot compact while the agent is running");
    }
    const checkpoint = await runtime.agent.compact("manual");
    if (!checkpoint) return null;
    return {
      summary: checkpoint.summary,
      tokensBefore: checkpoint.tokensBefore,
    };
  }

  async deleteSession(sessionId: string, userId: string | null): Promise<void> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = this.runtimes.get(session.id);
    if (runtime) {
      runtime.agent.abort();
      await runtime.agent.waitForIdle();
      this.runtimes.delete(session.id);
    }
    this.budgets.delete(session.id);
    await deleteAgentSession(this.db, session.id);
  }

  async waitForIdle(sessionId: string): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (runtime) await runtime.agent.waitForIdle();
  }

  /**
   * Subscribes to a session's live events *and* captures the snapshot in one
   * synchronous turn.
   *
   * This is the race fix for `agent_end` loss: any event emitted before this
   * call is already part of the returned snapshot (`event.seq <= snapshot.seq`),
   * and any event emitted afterwards is delivered to `listener` with a strictly
   * greater `seq`. There is no window in which an event is both missing from the
   * snapshot and never delivered.
   */
  async subscribeWithSnapshot(
    sessionId: string,
    userId: string | null,
    listener: AgentStreamListener,
  ): Promise<{ snapshot: AgentSessionSnapshot; unsubscribe: () => void }> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = await this.ensureRuntime(session);

    // No `await` between capturing the snapshot and registering the listener:
    // the JavaScript event loop cannot interleave another event here.
    runtime.subscribers.add(listener);
    return {
      snapshot: {
        session: this.toView(runtime),
        messages: [...runtime.agent.state.messages],
        seq: runtime.eventSeq,
      },
      unsubscribe: () => runtime.subscribers.delete(listener),
    };
  }

  /** Runs the multi-agent research team once. Results are not persisted yet. */
  async runTeam(input: TeamRunInput): Promise<TeamRunResult> {
    return this.teamRuns.run(input);
  }

  private async requireSession(sessionId: string, userId: string | null) {
    const session = await findAgentSession(this.db, sessionId);
    if (!session) throw new HttpError(404, "NOT_FOUND", "Agent session not found");
    if (session.userId && session.userId !== userId) {
      throw new HttpError(403, "FORBIDDEN", "You do not have access to this session");
    }
    return session;
  }

  private async ensureRuntime(session: AgentSessionRecord): Promise<Runtime> {
    const existing = this.runtimes.get(session.id);
    if (existing) return existing;

    const loading = this.loading.get(session.id);
    if (loading) return loading;

    const promise = this.loadRuntime(session);
    this.loading.set(session.id, promise);
    try {
      return await promise;
    } finally {
      this.loading.delete(session.id);
    }
  }

  private async loadRuntime(session: AgentSessionRecord): Promise<Runtime> {
    const stored = await listAgentMessages(this.db, session.id);
    let messages = stored.map((message) => AgentMessageSchema.parse(message));
    const preset = await resolveAgentPreset(
      this.db,
      session.presetId ?? null,
      session.userId ?? null,
    );
    const basePrompt = buildSystemPrompt({
      modelLabel: this.provider.label,
      instrumentCount: DEMO_UNIVERSE.length,
      defaultMarket: this.defaultMarket,
    });
    const skillPrompt = skillPromptFor(preset);
    const systemPrompt = [
      basePrompt,
      preset.systemPrompt.trim().length === 0
        ? ""
        : `## 专家模式：${preset.name}\n${preset.systemPrompt.trim()}`,
      skillPrompt,
    ]
      .filter((part) => part.length > 0)
      .join("\n\n");

    // Market modules and the system prompt evolve over time. Refresh the
    // persisted system message so old sessions inherit A-share defaults.
    if (messages[0]?.role === "system" && messages[0].content !== systemPrompt) {
      messages = [{ ...messages[0], content: systemPrompt }, ...messages.slice(1)];
      await replaceAgentMessages(this.db, session.id, messages);
    }

    const sessionModel =
      preset.model !== undefined && preset.model !== null && preset.model.length > 0
        ? { ...this.provider.model, id: preset.model }
        : this.provider.model;
    const agent = new Agent({
      id: session.id,
      systemPrompt,
      model: sessionModel,
      tools: applyToolDefaults(
        toolsForPreset(createEpochTools({ db: this.db, cache: this.cache }), preset),
        preset.toolDefaults ?? {},
      ) as AgentTool[],
      messages,
      streamFn: this.provider.streamFn,
      summarize: this.provider.summarize,
      maxTurns: this.maxTurns,
      autoCompact: this.autoCompact,
      compaction: { keepRecentTokens: 16_000, reserveTokens: 4_096 },
      beforeToolCall: ({ toolCall }) => {
        this.logger.debug({ sessionId: session.id, tool: toolCall.name }, "agent tool call");
        return undefined;
      },
    });

    // A budget created at session creation wins (it also covers estimated
    // spend). After an API restart the map is empty, so reconstruct the real
    // usage persisted on assistant messages instead of starting from zero.
    const budget =
      this.budgets.get(session.id) ??
      new TokenBudget(this.tokenBudgetLimit, tokensUsedFromMessages(messages));
    this.budgets.set(session.id, budget);

    const runtime: Runtime = {
      session,
      agent,
      budget,
      subscribers: new Set(),
      eventSeq: 0,
      endSeen: false,
    };

    agent.subscribe(async (event) => {
      // Assign the sequence before any I/O: agent state is already applied when
      // listeners run, so a snapshot captured while this handler is in flight
      // already contains this event and reports a seq that covers it. Delivery
      // still waits for persistence, so a subscriber that sees `agent_end`
      // knows every earlier `message_end` was written first.
      runtime.eventSeq += 1;
      const envelope: AgentStreamEvent = { seq: runtime.eventSeq, event };
      await this.handleEvent(runtime, event);
      for (const subscriber of [...runtime.subscribers]) {
        try {
          await subscriber(envelope);
        } catch (error) {
          this.logger.warn({ error, sessionId: session.id }, "agent subscriber failed");
        }
      }
    });

    if (messages.length === 0) {
      const system = agent.state.messages[0];
      if (system) await appendAgentMessage(this.db, session.id, system);
    }

    this.evictIfNeeded();
    this.runtimes.set(session.id, runtime);
    return runtime;
  }

  private async handleEvent(runtime: Runtime, event: AgentEvent): Promise<void> {
    switch (event.type) {
      case "agent_start": {
        runtime.endSeen = false;
        break;
      }
      case "message_end": {
        await appendAgentMessage(this.db, runtime.session.id, event.message);
        await this.chargeBudget(runtime, event.message);
        if (event.message.role === "user" && runtime.session.title === "New analysis") {
          const title = event.message.content.replace(/\s+/g, " ").trim().slice(0, 60);
          if (title) {
            runtime.session.title = title;
            await touchAgentSession(this.db, runtime.session.id, title);
          }
        }
        break;
      }
      case "compaction_end": {
        await replaceAgentMessages(this.db, runtime.session.id, event.messages);
        await recordAgentCompaction(this.db, {
          sessionId: runtime.session.id,
          summary: event.summary,
          tokensBefore: event.tokensBefore,
          messagesSummarized: event.messagesSummarized,
        });
        break;
      }
      case "agent_end": {
        runtime.endSeen = true;
        runtime.session.updatedAt = new Date().toISOString();
        await touchAgentSession(this.db, runtime.session.id);
        break;
      }
    }
  }

  private isRunning(runtime: Runtime): boolean {
    return runtime.agent.state.isStreaming && !runtime.endSeen;
  }

  /**
   * Charges one completed turn to the session budget and records it in the
   * usage ledger.
   *
   * Provider-reported usage is preferred. When a provider omits usage the
   * transcript is estimated in characters and the budget is flagged
   * `estimated`. Failed/aborted turns without usage are not charged: they
   * produced no billable completion, and punishing a user for a provider
   * outage would be worse than under-counting one failed request.
   *
   * The ledger row is the same charge, attributed to `role = "assistant"`; it is
   * written before the next event is delivered, so a usage GET after
   * `waitForIdle` sees the turn. A write failure only warns: a spending record
   * must never corrupt or abort the transcript it explains.
   */
  private async chargeBudget(runtime: Runtime, message: AgentMessage): Promise<void> {
    if (message.role !== "assistant") return;

    const real = message.usage.totalTokens;
    if (Number.isFinite(real) && real > 0) {
      runtime.budget.charge(real);
      await this.recordSessionUsage(runtime, message.model, Math.ceil(real), false);
      return;
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") return;

    const estimated = estimateMessageTokens(runtime.agent.state.messages);
    if (estimated > 0) {
      runtime.budget.charge(estimated, { estimated: true });
      await this.recordSessionUsage(runtime, message.model, estimated, true);
    }
  }

  /**
   * Appends one `role = "assistant"` usage event for a session turn.
   *
   * The model is the one the assistant message actually ran with (a routed
   * model can differ from the session default), falling back to the session's
   * model for a provider that omits it.
   */
  private async recordSessionUsage(
    runtime: Runtime,
    model: string,
    tokens: number,
    estimated: boolean,
  ): Promise<void> {
    try {
      await appendUsageEvent(this.db, {
        sessionId: runtime.session.id,
        role: "assistant",
        model: model || runtime.session.model,
        tokens,
        estimated,
      });
    } catch (error) {
      this.logger.warn(
        { error, sessionId: runtime.session.id },
        "failed to record agent usage event",
      );
    }
  }

  private toView(runtime: Runtime): AgentSessionView {
    return {
      id: runtime.session.id,
      title: runtime.session.title,
      model: runtime.session.model,
      provider: runtime.session.provider,
      presetId: runtime.session.presetId ?? null,
      createdAt: runtime.session.createdAt,
      updatedAt: runtime.session.updatedAt,
      running: this.isRunning(runtime),
      messages: [...runtime.agent.state.messages],
      budget: runtime.budget.snapshot(),
    };
  }

  private evictIfNeeded(): void {
    if (this.runtimes.size < this.maxRuntimes) return;
    for (const [id, runtime] of this.runtimes) {
      if (runtime.agent.state.isStreaming) continue;
      runtime.agent.abort();
      this.runtimes.delete(id);
      this.pruneBudgets();
      return;
    }
  }

  /**
   * Bounds the budget map: evicted sessions keep their spend while the process
   * is up, but a long-lived API must not accumulate one entry per session
   * forever. Oldest non-loaded budgets are dropped (they rebuild from persisted
   * usage if the session comes back).
   */
  private pruneBudgets(): void {
    const MAX_BUDGETS = 512;
    if (this.budgets.size <= MAX_BUDGETS) return;
    for (const id of this.budgets.keys()) {
      if (this.runtimes.has(id)) continue;
      this.budgets.delete(id);
      if (this.budgets.size <= MAX_BUDGETS) return;
    }
  }
}

/** Clamps the usage-report page size into the documented 1..100 range. */
function clampUsageLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return AGENT_USAGE_DEFAULT_LIMIT;
  return Math.min(AGENT_USAGE_MAX_LIMIT, Math.max(1, Math.floor(value)));
}

function usageTotals(sessions: readonly SessionUsageEntry[]): AgentUsageTotals {
  return {
    used: sessions.reduce((sum, entry) => sum + entry.session.used, 0),
    estimated: sessions.some((entry) => entry.session.estimated),
    // Additive split of `used` (used === real + estimatedTokens), so a client can
    // render measured vs estimated without re-deriving the charge rule.
    real: sessions.reduce((sum, entry) => sum + entry.real, 0),
    estimatedTokens: sessions.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
  };
}
