import {
  type AutomationCondition,
  type AutomationKind,
  type AutomationSchedule,
  liveSession,
  matchesCondition,
  nextDailyRun,
  type QuoteSample,
} from "@epoch/core";
import {
  type AgentAutomation,
  createAgentAutomation,
  deleteAgentAutomation,
  findAgentAutomation,
  listAgentAutomations,
  listEnabledAgentAutomations,
  markAgentAutomationRun,
  setAgentAutomationSchedulerState,
  updateAgentAutomation,
} from "@epoch/db";
import type { Logger } from "pino";
import type { AgentService } from "../agent/service";
import type { AutomationBody, AutomationDto } from "../contracts/automations";
import type { TtlCache } from "../lib/cache";
import { badRequest, notFound } from "../lib/errors";
import { getSummaries, marketOfSymbol } from "../services/market";
import { assertBinding, bindSession } from "./binding";

/** Default polling cadence; fine-grained enough for a daily clock and a 12s quote cache. */
export const AUTOMATION_TICK_MS = 30_000;

export function toAutomationDto(row: AgentAutomation): AutomationDto {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled,
    prompt: row.prompt,
    presetId: row.presetId,
    schedule: row.schedule ?? null,
    condition: row.condition ?? null,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    sessionId: row.sessionId,
    lastSessionId: row.lastSessionId,
    lastStatus: row.lastStatus,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertConfigured(
  kind: AutomationKind,
  schedule: AutomationSchedule | null,
  condition: AutomationCondition | null,
): void {
  if (kind === "schedule" && schedule === null) {
    throw badRequest("A schedule automation needs a daily time");
  }
  if (kind === "condition" && condition === null) {
    throw badRequest("A condition automation needs a market condition");
  }
}

function assertEditable(row: AgentAutomation, userId: string | null): void {
  if (row.userId !== userId) {
    throw notFound(`Unknown automation "${row.id}"`);
  }
}

export async function listAutomations(
  db: Parameters<typeof listAgentAutomations>[0],
  userId: string | null,
): Promise<AutomationDto[]> {
  const rows = await listAgentAutomations(db, userId);
  return rows.map(toAutomationDto);
}

export async function createAutomation(
  db: Parameters<typeof createAgentAutomation>[0],
  userId: string | null,
  body: AutomationBody,
  agent: AgentService,
): Promise<AutomationDto> {
  const schedule = body.schedule ?? null;
  const condition = body.condition ?? null;
  assertConfigured(body.kind, schedule, condition);
  const now = new Date();
  const sessionId = await bindSession(
    db,
    agent,
    userId,
    body.sessionId,
    body.presetId ?? null,
    `自动任务 · ${body.name}`,
  );
  const row = await createAgentAutomation(db, {
    sessionId,
    userId,
    name: body.name,
    kind: body.kind,
    enabled: body.enabled ?? true,
    prompt: body.prompt,
    presetId: body.presetId ?? null,
    schedule,
    condition,
    nextRunAt: schedule === null ? null : nextDailyRun(schedule, now),
  });
  if (row === undefined) throw new Error("Failed to create automation");
  return toAutomationDto(row);
}

export async function updateAutomation(
  db: Parameters<typeof updateAgentAutomation>[0],
  userId: string | null,
  id: string,
  patch: Partial<AutomationBody>,
  agent: AgentService,
): Promise<AutomationDto> {
  const existing = await findAgentAutomation(db, id);
  if (existing === null) throw notFound(`Unknown automation "${id}"`);
  assertEditable(existing, userId);

  const kind = patch.kind ?? existing.kind;
  const schedule = patch.schedule !== undefined ? patch.schedule : existing.schedule;
  const condition = patch.condition !== undefined ? patch.condition : existing.condition;
  assertConfigured(kind, schedule ?? null, condition ?? null);

  const now = new Date();
  const preset = patch.presetId === undefined ? existing.presetId : patch.presetId;
  const sessionId =
    patch.sessionId === undefined
      ? existing.sessionId
      : await bindSession(
          db,
          agent,
          userId,
          patch.sessionId,
          preset,
          `自动任务 · ${patch.name ?? existing.name}`,
        );
  if (patch.sessionId === undefined && (patch.enabled === true || patch.presetId !== undefined))
    await assertBinding(db, userId, sessionId, preset);
  const row = await updateAgentAutomation(db, id, userId, {
    sessionId,
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.kind === undefined ? {} : { kind: patch.kind }),
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.prompt === undefined ? {} : { prompt: patch.prompt }),
    ...(patch.presetId === undefined ? {} : { presetId: patch.presetId }),
    ...(patch.schedule === undefined ? {} : { schedule: patch.schedule }),
    ...(patch.condition === undefined ? {} : { condition: patch.condition }),
    nextRunAt: kind === "schedule" && schedule !== null ? nextDailyRun(schedule, now) : null,
    // A changed condition starts a fresh edge; re-arming avoids firing on the
    // very next tick for a condition that was already true before the edit.
    conditionArmed:
      kind === "condition" && (patch.condition !== undefined || patch.kind !== undefined)
        ? false
        : undefined,
  });
  if (row === null) throw notFound(`Unknown automation "${id}"`);
  return toAutomationDto(row);
}

export async function removeAutomation(
  db: Parameters<typeof deleteAgentAutomation>[0],
  userId: string | null,
  id: string,
): Promise<void> {
  const existing = await findAgentAutomation(db, id);
  if (existing === null) throw notFound(`Unknown automation "${id}"`);
  assertEditable(existing, userId);
  const deleted = await deleteAgentAutomation(db, id, userId);
  if (!deleted) throw notFound(`Unknown automation "${id}"`);
}

export interface ExecuteDeps {
  db: Parameters<typeof markAgentAutomationRun>[0];
  agent: AgentService;
}

const active = new Set<string>();
/** Only the configured session may receive a scheduled or manual prompt. */
export async function executeAutomation(
  deps: ExecuteDeps,
  row: AgentAutomation,
): Promise<{ sessionId: string }> {
  const startedAt = new Date();
  const sessionId = await assertBinding(deps.db, row.userId, row.sessionId, row.presetId);
  if (active.has(sessionId)) throw badRequest("会话正在启动其他任务");
  active.add(sessionId);
  try {
    const state = await deps.agent.getSession(sessionId, row.userId);
    if (state.running) throw badRequest("会话正在运行");
    const latest = await findAgentAutomation(deps.db, row.id);
    if (
      !latest ||
      latest.sessionId !== sessionId ||
      latest.updatedAt.getTime() !== row.updatedAt.getTime()
    )
      throw badRequest("任务配置已变更");
    try {
      await markAgentAutomationRun(deps.db, row.id, {
        lastRunAt: startedAt,
        lastSessionId: sessionId,
        lastStatus: "running",
        lastError: null,
      });
      await deps.agent.prompt(sessionId, row.prompt, "prompt", row.userId, row.id);
      return { sessionId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await markAgentAutomationRun(deps.db, row.id, {
        lastRunAt: startedAt,
        lastStatus: "failed",
        lastError: message,
      }).catch(() => {});
      throw error;
    }
  } finally {
    active.delete(sessionId);
  }
}

/** Manual "run now": ownership is checked before executing. */
export async function runAutomationNow(
  deps: ExecuteDeps,
  userId: string | null,
  id: string,
): Promise<{ sessionId: string }> {
  const row = await findAgentAutomation(deps.db, id);
  if (row === null) throw notFound(`Unknown automation "${id}"`);
  assertEditable(row, userId);
  return executeAutomation(deps, row);
}

async function quoteFor(
  db: ExecuteDeps["db"],
  cache: TtlCache,
  symbol: string,
): Promise<QuoteSample | null> {
  const market = marketOfSymbol(symbol);
  if (market === undefined) return null;
  const summaries = await getSummaries(db, cache, market);
  const quote = summaries.find((summary) => summary.symbol === symbol)?.quote;
  return quote === undefined ? null : { price: quote.price, changePercent: quote.changePercent };
}

export interface AutomationSchedulerDeps extends ExecuteDeps {
  cache: TtlCache;
  logger: Logger;
  intervalMs?: number;
  observe?: (work: () => Promise<void>) => Promise<void>;
  now?: () => Date;
  /** Test seam: read the condition quote without touching market storage. */
  quoteFor?: (symbol: string) => Promise<QuoteSample | null>;
}

/**
 * One scheduler pass, exported separately so tests can drive it deterministically.
 *
 * Failures are contained per rule: one broken automation must not stop the rest
 * of the batch, and a scheduled run that throws still advances `nextRunAt`
 * (otherwise a permanently failing rule would retry every 30s forever).
 */
export async function tickAutomations(deps: AutomationSchedulerDeps): Promise<void> {
  const { tickFlows } = await import("./auction-flow");
  await tickFlows(deps, deps.now?.().getTime()).catch((error) =>
    deps.logger.error({ error }, "auction flow failed"),
  );
  const now = (deps.now ?? (() => new Date()))();
  const rows = await listEnabledAgentAutomations(deps.db);

  for (const row of rows) {
    try {
      if (row.kind === "schedule" && row.schedule !== null) {
        if (row.nextRunAt === null) {
          await setAgentAutomationSchedulerState(deps.db, row.id, {
            nextRunAt: nextDailyRun(row.schedule, now),
          });
          continue;
        }
        if (row.nextRunAt.getTime() > now.getTime()) continue;
        try {
          await executeAutomation(deps, row);
        } finally {
          await setAgentAutomationSchedulerState(deps.db, row.id, {
            nextRunAt: nextDailyRun(row.schedule, new Date(now.getTime() + 1_000)),
          });
        }
        continue;
      }

      if (row.kind === "condition" && row.condition !== null) {
        const market = marketOfSymbol(row.condition.symbol);
        if (market && !liveSession(market, now).live) continue;
        const quote = await (deps.quoteFor?.(row.condition.symbol) ??
          quoteFor(deps.db, deps.cache, row.condition.symbol));
        if (quote === null) continue;
        const matched = matchesCondition(row.condition, quote);
        if (matched && !row.conditionArmed) {
          try {
            await executeAutomation(deps, row);
          } finally {
            await setAgentAutomationSchedulerState(deps.db, row.id, { conditionArmed: true });
          }
        } else if (!matched && row.conditionArmed) {
          await setAgentAutomationSchedulerState(deps.db, row.id, { conditionArmed: false });
        }
      }
    } catch (error) {
      deps.logger.error({ error, automationId: row.id }, "automation tick failed");
    }
  }
}

/** Starts the background loop; returns a stop function for graceful shutdown. */
export function startAutomationScheduler(deps: AutomationSchedulerDeps): () => void {
  let stopped = false;
  let busy = false;
  const intervalMs = deps.intervalMs ?? AUTOMATION_TICK_MS;

  const run = (): void => {
    if (stopped || busy) return;
    busy = true;
    (deps.observe ? deps.observe(() => tickAutomations(deps)) : tickAutomations(deps))
      .catch((error: unknown) => deps.logger.error({ error }, "automation scheduler tick failed"))
      .finally(() => {
        busy = false;
      });
  };

  const timer = setInterval(run, deps.observe ? 5000 : intervalMs);
  timer.unref?.();
  run();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
