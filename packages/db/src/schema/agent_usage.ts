import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { agentSessions } from "./agent";

/**
 * Role-attributed token usage events.
 *
 * The platform already replays a session's transcript to explain spend, but a
 * transcript cannot answer "which role spent these tokens": a session is one
 * assistant, while a research-team run is up to six isolated role calls. This
 * table is that missing ledger. One row records one billable call, attributed to
 * the role that made it:
 *
 *   - a normal session turn: `role = "assistant"`, `session_id` set, `run_id` null;
 *   - one research-team role call: `role = "proposer" | …`, `run_id` set,
 *     `session_id` null (a team run is not a chat session).
 *
 * `tokens` is the amount the provider reported when it reported usage, and a
 * character-based estimate otherwise; `estimated` says which one it is, so an
 * aggregate can report measured and estimated spend separately instead of
 * blending them. Rows are append-only: the repository exposes only
 * `appendUsageEvent` and read helpers.
 *
 * The `session_id` foreign key cascades on session deletion, matching the
 * transcript rows this ledger explains: deleting a session deletes its
 * attributable spend with it. A team run has no session, so its rows survive as
 * long as the run does (the `run_id` is a plain id, not a foreign key, for the
 * same reason `team_runs.run_id` is: usage is evidence, not a child row).
 */

export const AGENT_USAGE_ROLES = [
  "proposer",
  "implementer",
  "critic",
  "replicator",
  "factChecker",
  "portfolioManager",
  "assistant",
] as const;

export type AgentUsageRole = (typeof AGENT_USAGE_ROLES)[number];

/** Generated from {@link AGENT_USAGE_ROLES} so the CHECK cannot drift from the type. */
const roleCheck = sql.raw(`"role" in (${AGENT_USAGE_ROLES.map((role) => `'${role}'`).join(", ")})`);

export const agentUsageEvents = sqliteTable(
  "agent_usage_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Chat session that paid for this call; null for a team run. */
    sessionId: text("session_id").references(() => agentSessions.id, { onDelete: "cascade" }),
    /** Orchestrator run that paid for this call; null for a normal session turn. */
    runId: text("run_id"),
    /** Role the call is attributed to. `assistant` is the normal chat session. */
    role: text("role", { enum: AGENT_USAGE_ROLES }).notNull(),
    /** Model id actually used for the call (per-role routing may differ). */
    model: text("model").notNull(),
    /** Tokens charged: provider-reported usage, or a character estimate. */
    tokens: integer("tokens").notNull(),
    /** True when `tokens` is a character estimate rather than provider usage. */
    estimated: integer("estimated", { mode: "boolean" }).notNull().default(false),
    /** Router task the role maps to (`reason` / `critique`); null for chat turns. */
    task: text("task"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    /** Session-scoped aggregates and "usage of this session, newest first". */
    index("agent_usage_events_session_idx").on(table.sessionId, table.createdAt),
    /** Run-scoped aggregates for a team run (no session id exists). */
    index("agent_usage_events_run_idx").on(table.runId, table.createdAt),
    /** Global recency listing (`GET /api/v1/agent/usage` events) and time filters. */
    index("agent_usage_events_created_idx").on(table.createdAt),
    check("agent_usage_events_tokens_check", sql`"tokens" >= 0`),
    check("agent_usage_events_role_check", roleCheck),
  ],
);

export type AgentUsageEventRow = typeof agentUsageEvents.$inferSelect;
export type NewAgentUsageEventRow = typeof agentUsageEvents.$inferInsert;
