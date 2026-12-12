import { randomUUID } from "node:crypto";
import type { TeamRunResult, TeamStage } from "@epoch/core";
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

/**
 * Persisted multi-agent team runs.
 *
 * The full audited payload lives in `result` as a JSON document (typed with the
 * `@epoch/core` `TeamRunResult` contract), while `status`, `verdict` and
 * `stage` are denormalised columns for cheap listing and filtering. The
 * repository derives those columns from the validated payload, so they cannot
 * disagree with the stored document.
 *
 * `hypothesis_id` is a plain id, deliberately without a foreign key: a team
 * run is evidence, and it must survive the deletion or archival of the
 * hypothesis it refines.
 *
 * `user_id` is the run's owner. It is nullable only so that rows written before
 * ownership existed remain readable by owner-less (administrative) queries;
 * `onDelete: "set null"` keeps the audit document when a user account is
 * deleted instead of erasing evidence.
 */

export const TEAM_RUN_STATUSES = ["completed", "halted", "failed"] as const;
export const TEAM_VERDICTS = ["pass", "reject", "no_trade"] as const;

const statusCheck = sql.raw(`"status" in ('completed', 'halted', 'failed')`);
const verdictCheck = sql.raw(`"verdict" in ('pass', 'reject', 'no_trade')`);

export const teamRuns = sqliteTable(
  "team_runs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Orchestrator run id (`team-<uuid>`); unique so a run is stored once. */
    runId: text("run_id").notNull(),
    /** Research hypothesis the run refines; null for exploratory runs. */
    hypothesisId: text("hypothesis_id"),
    /**
     * Owner of the run; null for rows written before ownership existed or by a
     * system job. An owner-filtered read treats null as "belongs to nobody".
     */
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    /** The research question handed to the team. */
    question: text("question").notNull(),
    status: text("status", { enum: TEAM_RUN_STATUSES }).notNull(),
    verdict: text("verdict", { enum: TEAM_VERDICTS }).notNull(),
    stage: text("stage").$type<TeamStage>().notNull(),
    /** Complete `TeamRunResult` document: every role artifact and gate decision. */
    result: text("result", { mode: "json" }).$type<TeamRunResult>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("team_runs_run_id_idx").on(table.runId),
    index("team_runs_created_idx").on(table.createdAt),
    index("team_runs_hypothesis_idx").on(table.hypothesisId),
    /** Owner-scoped listings (`WHERE user_id = … ORDER BY created_at DESC`). */
    index("team_runs_user_idx").on(table.userId),
    check("team_runs_status_check", statusCheck),
    check("team_runs_verdict_check", verdictCheck),
  ],
);

export type TeamRunRow = typeof teamRuns.$inferSelect;
export type NewTeamRunRow = typeof teamRuns.$inferInsert;
