import { and, desc, eq, gte, lte, type SQL, sql } from "drizzle-orm";
import { agentSessions } from "../schema/agent";
import { AGENT_USAGE_ROLES, type AgentUsageRole, agentUsageEvents } from "../schema/agent_usage";
import { teamRuns } from "../schema/team";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Role-attributed usage ledger: append and aggregate.
 *
 * The transcript replay in `apps/api/src/agent/usage.ts` stays the source of
 * truth for *session* spend (it needs no write path and survives restarts by
 * construction). This repository answers the question a transcript cannot —
 * "which role spent it" — with one immutable row per billable call.
 *
 * Reads are grouped in SQL so the API never loads a full history to answer one
 * GET, and every read accepts the same optional scope (owner / session / run /
 * time window) so the route and the team service cannot disagree about what
 * "the report" covers.
 */

/** One append-only usage row with the API-facing ISO timestamp. */
export type AgentUsageEventRecord = Omit<typeof agentUsageEvents.$inferSelect, "createdAt"> & {
  createdAt: string;
};

/** Input for {@link appendUsageEvent}. `sessionId` and `runId` are exclusive by convention. */
export interface AppendUsageEventInput {
  /** Chat session that paid for the call; null/omitted for a team run. */
  sessionId?: string | null;
  /** Team run that paid for the call; null/omitted for a chat turn. */
  runId?: string | null;
  role: AgentUsageRole;
  /** Model id actually used (role routing may pick a different model per call). */
  model: string;
  /** Tokens charged: provider usage or a character estimate; never negative. */
  tokens: number;
  /** True when `tokens` is an estimate rather than provider-reported usage. */
  estimated?: boolean;
  /** Router task, when the call came from a role (`reason` / `critique`). */
  task?: string | null;
  /** Test/backfill seam; defaults to now. */
  createdAt?: Date;
}

/** Scope shared by the usage aggregates. All fields are optional and combine with AND. */
export interface UsageFilter {
  /** Inclusive lower bound on `created_at`. */
  from?: Date;
  /** Inclusive upper bound on `created_at`. */
  to?: Date;
  /** Only calls paid by this chat session. */
  sessionId?: string;
  /** Only calls paid by this team run. */
  runId?: string;
  /**
   * Only calls attributable to this user: events of their chat sessions plus
   * events of team runs they own. Neither relation can leak another user's
   * spend, and a null owner matches nothing.
   */
  userId?: string;
}

/** Per-role spend inside a {@link UsageSummary}. */
export interface RoleUsageTotals {
  /** Tokens charged to this role (measured + estimated). */
  tokens: number;
  /** Provider-reported part of `tokens`. */
  real: number;
  /** Estimated part of `tokens`. */
  estimated: number;
  /** Number of recorded calls, so an average can be derived. */
  calls: number;
}

/** Aggregated spend; `byRole` only contains roles that recorded at least one call. */
export interface UsageSummary {
  /** Tokens charged across every role (measured + estimated). */
  total: number;
  /** Provider-reported tokens only. */
  real: number;
  /** Estimated tokens only. */
  estimated: number;
  byRole: Partial<Record<AgentUsageRole, RoleUsageTotals>>;
}

/** One chat session's totals, newest activity first. */
export interface SessionUsageTotals {
  sessionId: string;
  /** Session title, when the row still exists. */
  title: string | null;
  tokens: number;
  real: number;
  estimated: number;
  calls: number;
  /** ISO timestamp of the newest event for the session. */
  lastAt: string;
}

/** Options for {@link listUsageEvents}. */
export interface ListUsageEventsOptions extends UsageFilter {
  /** Maximum rows returned (1..100); defaults to 20. */
  limit?: number;
}

const DEFAULT_EVENT_LIMIT = 20;
const MAX_EVENT_LIMIT = 100;

function toUsageEventRecord(row: typeof agentUsageEvents.$inferSelect): AgentUsageEventRecord {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

function rangeCondition(filter: UsageFilter) {
  const conditions: SQL[] = [];
  if (filter.from) conditions.push(gte(agentUsageEvents.createdAt, filter.from));
  if (filter.to) conditions.push(lte(agentUsageEvents.createdAt, filter.to));
  return conditions;
}

/**
 * SQL predicate for owner scoping.
 *
 * An event has no user column of its own: a chat event is owned through its
 * session, a team event through its run (`team_runs.user_id`). Both lookups are
 * `exists` subqueries so the aggregate stays one query and an event with neither
 * an owned session nor an owned run matches no user.
 */
function ownerCondition(userId: string): SQL {
  return sql`(
    exists (
      select 1 from ${agentSessions}
      where ${agentSessions.id} = ${agentUsageEvents.sessionId}
        and ${agentSessions.userId} = ${userId}
    )
    or exists (
      select 1 from ${teamRuns}
      where ${teamRuns.runId} = ${agentUsageEvents.runId}
        and ${teamRuns.userId} = ${userId}
    )
  )`;
}

function scopeConditions(filter: UsageFilter): SQL[] {
  const conditions = rangeCondition(filter);
  if (filter.sessionId) conditions.push(eq(agentUsageEvents.sessionId, filter.sessionId));
  if (filter.runId) conditions.push(eq(agentUsageEvents.runId, filter.runId));
  if (filter.userId) conditions.push(ownerCondition(filter.userId));
  return conditions;
}

function whereClause(conditions: readonly SQL[]): SQL | undefined {
  if (conditions.length === 0) return undefined;
  return and(...conditions);
}

/**
 * Appends one usage row and returns it.
 *
 * Append-only by design: there is deliberately no update/delete helper, so a
 * charge cannot be rewritten after the fact. A negative or fractional token
 * count is rejected here (and again by the table CHECK) instead of corrupting
 * every aggregate derived from the ledger.
 */
export async function appendUsageEvent(
  db: Db,
  input: AppendUsageEventInput,
): Promise<AgentUsageEventRecord> {
  const tokens = Math.trunc(input.tokens);
  if (!Number.isFinite(input.tokens) || tokens < 0) {
    throw new RangeError(`Usage tokens must be a non-negative integer, got ${input.tokens}`);
  }
  if (input.sessionId != null && input.runId != null) {
    throw new TypeError("A usage event belongs to a chat session or a team run, not both");
  }

  const [row] = await db
    .insert(agentUsageEvents)
    .values({
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
      role: input.role,
      model: input.model,
      tokens,
      estimated: input.estimated ?? false,
      task: input.task ?? null,
      createdAt: input.createdAt ?? new Date(),
    })
    .returning();
  if (!row) throw new Error("Failed to append agent usage event");
  return toUsageEventRecord(row);
}

/**
 * Aggregates spend over the given scope.
 *
 * `total` sums measured and estimated tokens; `real` is the provider-reported
 * part that would survive a replay exactly, `estimated` the part that would not.
 * Grouping happens in SQL (`role` × `estimated`), so one aggregate is a handful
 * of rows no matter how long the ledger is.
 */
export async function sumUsage(db: Db, filter: UsageFilter = {}): Promise<UsageSummary> {
  const rows = await db
    .select({
      role: agentUsageEvents.role,
      estimated: agentUsageEvents.estimated,
      tokens: sql<number>`coalesce(sum(${agentUsageEvents.tokens}), 0)`,
      calls: sql<number>`count(*)`,
    })
    .from(agentUsageEvents)
    .where(whereClause(scopeConditions(filter)))
    .groupBy(agentUsageEvents.role, agentUsageEvents.estimated);

  const summary: UsageSummary = { total: 0, real: 0, estimated: 0, byRole: {} };
  for (const row of rows) {
    const tokens = Number(row.tokens);
    const calls = Number(row.calls);
    const role = row.role;
    const entry = summary.byRole[role] ?? { tokens: 0, real: 0, estimated: 0, calls: 0 };
    entry.tokens += tokens;
    entry.calls += calls;
    if (row.estimated) {
      entry.estimated += tokens;
      summary.estimated += tokens;
    } else {
      entry.real += tokens;
      summary.real += tokens;
    }
    summary.byRole[role] = entry;
    summary.total += tokens;
  }
  return summary;
}

/**
 * Recent usage events, newest first.
 *
 * `rowid` breaks `created_at` ties: several role calls of one team run are often
 * written in the same millisecond, and insertion order is the true order they
 * completed in.
 */
export async function listUsageEvents(
  db: Db,
  options: ListUsageEventsOptions = {},
): Promise<AgentUsageEventRecord[]> {
  const limit = clampLimit(options.limit);
  const rows = await db
    .select()
    .from(agentUsageEvents)
    .where(whereClause(scopeConditions(options)))
    .orderBy(desc(agentUsageEvents.createdAt), sql`rowid desc`)
    .limit(limit);
  return rows.map(toUsageEventRecord);
}

/**
 * Per-session totals for the newest sessions, newest activity first.
 *
 * Team events (`session_id is null`) are excluded: they are attributed to a run,
 * not a session, and belong to {@link sumUsage} scoped by `runId` instead.
 */
export async function listUsageBySession(
  db: Db,
  limit = DEFAULT_EVENT_LIMIT,
): Promise<SessionUsageTotals[]> {
  const rows = await db
    .select({
      sessionId: agentUsageEvents.sessionId,
      title: agentSessions.title,
      tokens: sql<number>`coalesce(sum(${agentUsageEvents.tokens}), 0)`,
      real: sql<number>`coalesce(sum(case when ${agentUsageEvents.estimated} = 0 then ${agentUsageEvents.tokens} else 0 end), 0)`,
      estimated: sql<number>`coalesce(sum(case when ${agentUsageEvents.estimated} = 1 then ${agentUsageEvents.tokens} else 0 end), 0)`,
      calls: sql<number>`count(*)`,
      lastAt: sql<number>`max(${agentUsageEvents.createdAt})`,
    })
    .from(agentUsageEvents)
    .leftJoin(agentSessions, eq(agentSessions.id, agentUsageEvents.sessionId))
    .where(sql`${agentUsageEvents.sessionId} is not null`)
    .groupBy(agentUsageEvents.sessionId)
    // `sessionId` breaks last-activity ties so the page order is deterministic.
    .orderBy(sql`max(${agentUsageEvents.createdAt}) desc`, desc(agentUsageEvents.sessionId))
    .limit(clampLimit(limit));

  return rows.map((row) => ({
    sessionId: row.sessionId as string,
    title: row.title,
    tokens: Number(row.tokens),
    real: Number(row.real),
    estimated: Number(row.estimated),
    calls: Number(row.calls),
    lastAt: toIsoString(Number(row.lastAt)),
  }));
}

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_EVENT_LIMIT;
  return Math.min(MAX_EVENT_LIMIT, Math.max(1, Math.floor(value)));
}

/** Re-exported for callers that only need the role union. */
export type { AgentUsageRole };
/** The role vocabulary is exported so API DTOs and this repository share one list. */
export { AGENT_USAGE_ROLES };
