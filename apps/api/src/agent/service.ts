import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  AgentMessageSchema,
  type AgentTool,
  type AssistantMessage,
  type LiveToolRun,
  reduceLiveTools,
} from "@epoch/agent";
import {
  collaborationName,
  defaultRoster,
  NO_TOOLS,
  rosterSchema,
} from "@epoch/agent/capabilities";
import { DEMO_UNIVERSE } from "@epoch/core";
import type { AgentSessionRecord } from "@epoch/db";
import {
  appendAgentMessage,
  appendUsageEvent,
  archivedResearch,
  branchSession,
  changeWorkspace,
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
  listWorkspaces,
  patchSession,
  replaceAgentMessages,
  saveWorkspaceFile,
  sumUsage,
  touchAgentSession,
  updateAgentPreset,
  workspaceFiles,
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
import { type ResearchContext, researchCapabilities } from "./capabilities";
import { compactionPolicy, compression } from "./compression";
import {
  AVAILABLE_MCP_SERVERS,
  applyToolDefaults,
  BUILTIN_MCP_SERVERS,
  BUILTIN_SKILLS,
  knownMcpServerIds,
  knownSkillIds,
  listPresetViews,
  resolveAgentPreset,
  safeDefaults,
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
import { type Collaboration, collaborationTool } from "./team/collaboration";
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
  enabledTools: string[];
  workspaceId: string | null;
  effort: AgentSessionRecord["effort"];
  parentId: string | null;
  archived: boolean;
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
  streaming?: AssistantMessage;
  liveRuns: Record<string, LiveToolRun>;
  /** Sequence of the last event reflected in the snapshot; later events are > seq. */
  seq: number;
}

interface Runtime {
  nextTrigger?: string;
  execution?: { runId: string; start: number; mode: string; trigger: string };
  session: AgentSessionRecord;
  agent: Agent;
  /** Per-session token spend guard, kept alongside the runtime. */
  budget: TokenBudget;
  subscribers: Set<AgentStreamListener>;
  /** Monotonic event counter. Reset when the runtime is evicted and reloaded. */
  eventSeq: number;
  liveRuns: Record<string, LiveToolRun>;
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
    input: {
      userId?: string | null;
      title?: string;
      presetId?: string | null;
      workspaceId?: string | null;
    } = {},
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
    await this.checkFolder(userId, input.workspaceId);
    const session = await createAgentSession(this.db, {
      workspaceId: input.workspaceId,
      userId,
      title: input.title,
      model: presetView?.model?.trim() || this.provider.model.id,
      provider: this.provider.model.provider,
      presetId,
    });
    // Initialized here so spend is tracked from the first prompt, including
    // sessions whose transcript is still empty.
    this.budgets.set(session.id, new TokenBudget(this.tokenBudgetLimit));
    return session;
  }

  folders(userId: string | null) {
    return listWorkspaces(this.db, userId);
  }
  private async checkFolder(userId: string | null, id?: string | null) {
    if (id && !(await this.folders(userId)).some((folder) => folder.id === id))
      throw new HttpError(404, "NOT_FOUND", "Workspace not found");
  }
  async folder(userId: string | null, command: import("@epoch/agent/workspace").FolderCommand) {
    const result = await changeWorkspace(this.db, userId, command);
    if (!result)
      throw new HttpError(409, "WORKSPACE_UNAVAILABLE", "Workspace not found or not empty");
    return result;
  }
  get models() {
    const { AGENT_MODEL, AGENT_FAST_MODEL, AGENT_DEEP_MODEL } = this.routing.env;
    return [
      ...new Set(
        [AGENT_MODEL, AGENT_FAST_MODEL, AGENT_DEEP_MODEL].filter((id): id is string => !!id),
      ),
    ];
  }

  private readonly changing = new Set<string>();
  async files(id: string, userId: string | null) {
    await this.requireSession(id, userId);
    return [...(await workspaceFiles(this.db, id)), ...(await archivedResearch(this.db, id))];
  }

  async manage(
    id: string,
    userId: string | null,
    command: import("@epoch/agent/workspace").WorkspaceCommand,
  ) {
    const session = await this.requireSession(id, userId);
    if (command.action === "delete") {
      if (command.confirm !== id)
        throw new HttpError(400, "INVALID_CONFIRMATION", "Confirm session id");
      if (
        this.changing.has(id) ||
        this.loading.has(id) ||
        this.runtimes.get(id)?.agent.state.isStreaming
      )
        throw new HttpError(409, "AGENT_BUSY", "Session busy");
      this.changing.add(id);
      try {
        await this.deleteSession(id, userId);
        return null;
      } finally {
        this.changing.delete(id);
      }
    }
    const runtime = await this.ensureRuntime(session);
    if (this.changing.has(id) || runtime.agent.state.isStreaming)
      throw new HttpError(409, "AGENT_BUSY", "Session busy");
    this.changing.add(id);
    try {
      const current = runtime.session;
      if (command.action === "branch") return await branchSession(this.db, current);
      if (command.action === "model" && !this.models.includes(command.model))
        throw new HttpError(400, "INVALID_MODEL", "Model unavailable");
      if (command.action === "move") await this.checkFolder(userId, command.workspaceId);
      if (command.action === "effort" && this.provider.kind === "mock" && command.effort !== "auto")
        throw new HttpError(400, "INVALID_MODEL", "Demo model does not support reasoning effort");
      const patch =
        command.action === "move"
          ? { workspaceId: command.workspaceId }
          : command.action === "effort"
            ? { effort: command.effort }
            : command.action === "rename"
              ? { title: command.title }
              : command.action === "model"
                ? { model: command.model, effort: "auto" as const }
                : { archived: command.archived };
      runtime.session = await patchSession(this.db, id, patch);
      if (command.action === "model" || command.action === "effort")
        runtime.agent.selectModel(runtime.session.model, runtime.session.effort);
      return runtime.session;
    } finally {
      this.changing.delete(id);
    }
  }

  async listSessions(userId: string | null) {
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
    await this.validateDefaults(userId, input.toolDefaults);
    this.validateTools(input.tools);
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
    await this.validateDefaults(userId, patch.toolDefaults);
    this.validateTools(patch.tools);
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
    const base = builtinPreset(id);
    if (base) {
      const key = overrideId(userId, id);
      const { builtin: _, id: original, ...defaults } = base;
      await this.db
        .insert(presetSchema.agentPresets)
        .values({ ...defaults, id: key, userId })
        .onConflictDoNothing();
      const saved = await updateAgentPreset(this.db, key, userId, patch);
      if (!saved) throw new HttpError(404, "NOT_FOUND", "Preset not found");
      return { ...saved, id: original, builtin: true };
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

  private tools(context?: ResearchContext, collaboration?: Collaboration) {
    return [
      ...createEpochTools({ db: this.db, cache: this.cache }).map((tool) => ({
        ...tool,
        optIn: false,
      })),
      ...researchCapabilities(this.db, context),
      collaborationTool(collaboration),
    ];
  }

  private async validateDefaults(
    userId: string,
    defaults?: Record<string, Record<string, unknown>>,
  ) {
    if (!defaults) return;
    const tools = this.tools();
    for (const [name, args] of Object.entries(defaults)) {
      if (name === collaborationName) {
        const config = rosterSchema.safeParse(args);
        if (!config.success)
          throw new HttpError(
            400,
            "INVALID_TEAM",
            "Expected 2–4 members with distinct responsibilities",
          );
        const allowed = new Set((await listPresetViews(this.db, userId)).map((p) => p.id));
        if (config.data.members.some((member) => !allowed.has(member.presetId)))
          throw new HttpError(400, "INVALID_TEAM", "Unknown member mode");
        continue;
      }
      if (name === "$skills") {
        for (const [key, value] of Object.entries(args))
          if (
            !knownSkillIds().includes(key) ||
            typeof value !== "string" ||
            !value.trim() ||
            value.length > 8000
          )
            throw new HttpError(400, "INVALID_SKILL", "Invalid skill body");
        continue;
      }
      if (
        name !== "compact_context" &&
        Object.keys(safeDefaults(name, args)).length !== Object.keys(args).length
      )
        throw new HttpError(400, "INVALID_TOOL", `Explicit arguments required for ${name}`);
      const spec =
        name === "compact_context" ? compression : tools.find((t) => t.name === name)?.parameters;
      if (!spec) throw new HttpError(400, "INVALID_TOOL", "Unknown tool");
      if (spec instanceof z.ZodObject) {
        const shape: Record<string, z.ZodType> = spec.shape;
        for (const [key, value] of Object.entries(args)) {
          if (!Object.hasOwn(shape, key) || !shape[key]?.safeParse(value).success)
            throw new HttpError(400, "INVALID_TOOL", `${name}.${key}`);
        }
      }
    }
  }
  private validateTools(names?: string[]) {
    if (!names || (names.length === 1 && names[0] === NO_TOOLS)) return;
    const known = new Set(this.tools().map((tool) => tool.name));
    const unknown = names.filter((name) => !known.has(name));
    if (unknown.length)
      throw new HttpError(400, "INVALID_TOOL", `Unknown tools: ${unknown.join(", ")}`);
  }

  async toolCatalog() {
    const usage = await countToolUsage(this.db);
    return {
      tools: this.tools().map((tool) => ({
        optIn: tool.optIn,
        name: tool.name,
        label: tool.label,
        labelZh: tool.labelZh ?? tool.label,
        description: tool.description,
        descriptionZh: tool.descriptionZh ?? tool.description,
        parameters: (() => {
          if (tool.name === collaborationName) return z.toJSONSchema(rosterSchema, { io: "input" });
          const input = z.toJSONSchema(
            tool.name === "compact_context" ? compression : tool.parameters,
            { io: "input" },
          );
          if (tool.name === "compact_context" || !input.properties) return input;
          return {
            ...input,
            properties: safeDefaults(tool.name, input.properties),
            required: input.required?.filter((key) =>
              Object.hasOwn(safeDefaults(tool.name, input.properties ?? {}), key),
            ),
          };
        })(),
        usage: usage[tool.name] ?? 0,
      })),
      skills: BUILTIN_SKILLS.map((skill) => ({
        id: skill.id,
        prompt: skill.prompt,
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
    const ledger = await sumUsage(this.db, { sessionId: session.id });
    if (ledger.total > replay.used) {
      replay.real = ledger.real;
      replay.estimatedTokens = ledger.estimated;
      replay.estimated = ledger.estimated > 0;
      replay.used = ledger.total;
    }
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
    trigger?: string,
  ): Promise<{ accepted: true; mode: PromptMode }> {
    const session = await this.requireSession(sessionId, userId);
    const runtime = await this.ensureRuntime(session);
    this.assertWritable(runtime);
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
      runtime.nextTrigger = trigger;
      void runtime.agent.prompt(text).catch((error: unknown) => {
        this.logger.error({ error, sessionId }, "agent run failed");
      });
      return { accepted: true, mode };
    }

    if (!this.isRunning(runtime) || runtime.agent.signal?.aborted) {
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

  private assertWritable(runtime: Runtime) {
    if (runtime.session.archived || this.changing.has(runtime.session.id))
      throw new HttpError(
        409,
        "AGENT_BUSY",
        "Restore the session or wait for the current operation",
      );
  }

  async rollover(sessionId: string, userId: string, summary: string) {
    const session = await this.requireSession(sessionId, userId);
    const runtime = await this.ensureRuntime(session);
    this.assertWritable(runtime);
    runtime.budget.assertAvailable();
    if (
      session.presetId !== "dragon" ||
      !runtime.agent.state.tools.some((t) => t.name === "compact_context")
    )
      throw new HttpError(403, "TOOL_DISABLED", "请先启用短线擒龙的上下文压缩工具");
    this.changing.add(sessionId);
    try {
      await runtime.agent.rollover(summary);
    } finally {
      this.changing.delete(sessionId);
    }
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
    this.assertWritable(runtime);
    if (!runtime.agent.state.tools.some((tool) => tool.name === "compact_context"))
      throw new HttpError(403, "TOOL_DISABLED", "Compaction is disabled");
    this.changing.add(sessionId);
    const checkpoint = await runtime.agent
      .compact("manual")
      .finally(() => this.changing.delete(sessionId));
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
        streaming: runtime.agent.state.streamingMessage,
        liveRuns: runtime.liveRuns,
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
    if (session.userId !== userId) {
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

    const sessionModel = { ...this.provider.model, id: session.model, effort: session.effort };
    // A budget created at session creation wins (it also covers estimated
    // spend). After an API restart the map is empty, so reconstruct the real
    // usage persisted on assistant messages instead of starting from zero.
    const budget =
      this.budgets.get(session.id) ??
      new TokenBudget(
        this.tokenBudgetLimit,
        Math.max(
          tokensUsedFromMessages(messages),
          (await sumUsage(this.db, { sessionId: session.id })).total,
        ),
      );
    this.budgets.set(session.id, budget);

    const agent: Agent = new Agent({
      id: session.id,
      systemPrompt,
      model: sessionModel,
      tools: applyToolDefaults(
        toolsForPreset(
          this.tools(
            {
              userId: session.userId ?? null,
              compact: () => agent.requestCompaction(),
              save: (name, content) => saveWorkspaceFile(this.db, session.id, name, content),
              prompt: () =>
                agent.state.messages.findLast((message) => message.role === "user")?.content ?? "",
              review: (question, signal) => {
                budget.assertAvailable();
                signal?.throwIfAborted();
                return this.teamRuns.run(
                  { question },
                  {
                    signal,
                    beforeRole: () => budget.assertAvailable(),
                    charge: (tokens, estimated) => budget.charge(tokens, { estimated }),
                  },
                );
              },
            },
            {
              leader: preset.name,
              roster: rosterSchema.parse(preset.toolDefaults?.[collaborationName] ?? defaultRoster),
              request: () => agent.state.messages.findLast((m) => m.role === "user"),
              presets: () => listPresetViews(this.db, session.userId ?? null),
              tools: createEpochTools({ db: this.db, cache: this.cache }) as AgentTool[],
              model: () => agent.state.model,
              streamFn: (request) => {
                budget.assertAvailable();
                return this.provider.streamFn(request);
              },
              charge: async (model, tokens, estimated, index) => {
                budget.charge(tokens, { estimated });
                await appendUsageEvent(this.db, {
                  sessionId: session.id,
                  role: "assistant",
                  model,
                  tokens,
                  estimated,
                  task: `team.member.${index + 1}`,
                }).catch((error) => this.logger.warn({ error }, "Member usage unavailable"));
              },
            },
          ),
          preset,
        ),
        preset.toolDefaults ?? {},
      ) as AgentTool[],
      messages,
      // One accepted prompt can trigger many model calls via tools and follow-ups.
      streamFn: (request) => {
        budget.assertAvailable();
        return this.provider.streamFn(request);
      },
      summarize: (context, signal) => {
        budget.assertAvailable();
        return this.provider.summarize(context, signal);
      },
      maxTurns: this.maxTurns,
      autoCompact:
        this.autoCompact &&
        toolsForPreset(this.tools(), preset).some((t) => t.name === "compact_context"),
      compaction: compactionPolicy(
        preset.toolDefaults?.compact_context,
        sessionModel.contextWindow,
      ),
      beforeToolCall: ({ toolCall }) => {
        const trigger = this.runtimes.get(session.id)?.execution?.trigger;
        if (
          trigger &&
          trigger !== "agent" &&
          [
            "short_term_ledger",
            "research_memory",
            "save_report",
            "propose_finding",
            "compact_context",
            "team_collaborate",
            "team_review",
          ].includes(toolCall.name)
        )
          return {
            block: true,
            reason: "Scheduled research cannot inherit interactive authorizations.",
          };
        if (trigger === "auction.analysis" && toolCall.name === "scan_opening_auction")
          return {
            block: true,
            reason: "Use the supplied opening evidence; do not re-fetch the market.",
          };
        this.logger.debug({ sessionId: session.id, tool: toolCall.name }, "agent tool call");
        return undefined;
      },
    });

    const runtime: Runtime = {
      session,
      agent,
      budget,
      subscribers: new Set(),
      eventSeq: 0,
      liveRuns: {},
      endSeen: false,
    };

    agent.subscribe(async (event) => {
      // Assign the sequence before any I/O: agent state is already applied when
      // listeners run, so a snapshot captured while this handler is in flight
      // already contains this event and reports a seq that covers it. Delivery
      // still waits for persistence, so a subscriber that sees `agent_end`
      // knows every earlier `message_end` was written first.
      runtime.eventSeq += 1;
      runtime.liveRuns = reduceLiveTools(runtime.liveRuns, event);
      // Subscribers added during persistence already have this event in their snapshot.
      const recipients = [...runtime.subscribers];
      const envelope: AgentStreamEvent = { seq: runtime.eventSeq, event };
      await this.handleEvent(runtime, event);
      for (const subscriber of recipients) {
        if (!runtime.subscribers.has(subscriber)) continue;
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
        runtime.execution = {
          runId: crypto.randomUUID(),
          start: Date.now(),
          mode: runtime.session.presetId ?? "standard",
          trigger: runtime.nextTrigger ?? "agent",
        };
        delete runtime.nextTrigger;
        await this.recordExecution(runtime, "running");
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
        await replaceAgentMessages(this.db, runtime.session.id, event.messages, {
          summary: event.summary,
          tokensBefore: event.tokensBefore,
          messagesSummarized: event.messagesSummarized,
        });
        break;
      }
      case "agent_end": {
        runtime.endSeen = true;
        const last = event.messages.findLast((m) => m.role === "assistant");
        await this.recordExecution(
          runtime,
          !last || last.stopReason === "error"
            ? "failed"
            : last.stopReason === "aborted"
              ? "aborted"
              : "ok",
        );
        delete runtime.execution;
        runtime.session.updatedAt = new Date().toISOString();
        await touchAgentSession(this.db, runtime.session.id);
        break;
      }
    }
  }

  private async recordExecution(runtime: Runtime, status: string) {
    const run = runtime.execution;
    if (!run) return;
    try {
      const { schema, appendAudit } = await import("@epoch/db");
      const { eq, and } = await import("drizzle-orm");
      const auto = schema.agentAutomations;
      const where = and(
        eq(auto.id, run.trigger),
        eq(auto.lastSessionId, runtime.session.id),
        eq(auto.lastStatus, "running"),
      );
      if (status !== "running" && run.trigger !== "agent") {
        await this.db
          .update(auto)
          .set({
            lastStatus: status === "ok" ? "completed" : "failed",
            lastError: status === "ok" ? null : status,
          })
          .where(where);
      }
      await appendAudit(this.db, {
        actorId: runtime.session.userId ?? null,
        entity: "agent.execution",
        entityId: run.runId,
        action: `agent.${status}`,
        payload: { ...run, duration: status === "running" ? null : Date.now() - run.start },
      });
    } catch (error) {
      this.logger.warn({ error }, "execution event unavailable");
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
      workspaceId: runtime.session.workspaceId,
      effort: runtime.session.effort,
      archived: runtime.session.archived,
      parentId: runtime.session.parentId,
      model: runtime.session.model,
      provider: runtime.session.provider,
      presetId: runtime.session.presetId ?? null,
      enabledTools: runtime.agent.state.tools.map((tool) => tool.name),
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
      // An idle SSE client must stay attached to the same runtime on its next prompt.
      if (runtime.agent.state.isStreaming || runtime.subscribers.size > 0 || this.changing.has(id))
        continue;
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

import { schema as presetSchema } from "@epoch/db";
import { builtinPreset, overrideId } from "./presets";
