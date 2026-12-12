import {
  type CreateTeamRunInput,
  CreateTeamRunInputSchema,
  type TeamGateOutcome,
  type TeamRun,
  TeamRunResultSchema,
} from "@epoch/core";
import { and, desc, eq } from "drizzle-orm";
import { teamRuns } from "../schema/team";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for multi-agent team runs.
 *
 * A run's whole audited payload is stored as one JSON document; the
 * `status`, `verdict` and `stage` columns are read back out of that validated
 * payload rather than accepted separately, so a listing query and the audit
 * document can never disagree.
 *
 * Every read accepts an optional owner filter. It is optional so that existing
 * callers keep their historical (unscoped) behaviour while the routes are
 * tightened one at a time; a caller that passes `userId` only ever sees that
 * user's runs. A null-owner row (written before ownership existed) matches no
 * owner filter, so it cannot leak to an arbitrary signed-in caller.
 */

/** Owner filter shared by the team-run reads. */
export interface TeamRunOwnerOptions {
  /** When set, only runs owned by this user are visible. */
  userId?: string | null;
}

/** Options for {@link listTeamRuns}. */
export interface ListTeamRunsOptions extends TeamRunOwnerOptions {
  /** Maximum number of rows returned; defaults to 30. */
  limit?: number;
}

/** `undefined` (no owner filter) or an exact owner match. */
function ownerCondition(options: TeamRunOwnerOptions) {
  return options.userId == null ? undefined : eq(teamRuns.userId, options.userId);
}

/** Maps the stored row onto the `@epoch/core` contract (ISO timestamp). */
function toTeamRun(row: typeof teamRuns.$inferSelect): TeamRun {
  return {
    id: row.id,
    runId: row.runId,
    hypothesisId: row.hypothesisId,
    userId: row.userId,
    question: row.question,
    status: row.status,
    verdict: row.verdict,
    stage: row.stage,
    result: row.result,
    createdAt: toIsoString(row.createdAt),
  };
}

/**
 * Stores one completed/halted/failed team run.
 *
 * `runId` is unique: storing the same run twice is a programming error (the
 * orchestrator mints a fresh id per run), not an idempotent retry, so the
 * second write fails loudly. `userId` is recorded as the owner; it is optional
 * for compatibility but should always be passed by the API layer.
 */
export async function createTeamRun(db: Db, input: CreateTeamRunInput): Promise<TeamRun> {
  const run = CreateTeamRunInputSchema.parse(input);

  const [row] = await db
    .insert(teamRuns)
    .values({
      runId: run.result.runId,
      hypothesisId: run.hypothesisId,
      userId: run.userId,
      question: run.question,
      status: run.result.status,
      verdict: run.result.verdict,
      stage: run.result.stage,
      result: run.result,
    })
    .returning();
  if (!row) throw new Error("Failed to create team run");
  return toTeamRun(row);
}

/**
 * Reads one run by its orchestrator run id, or null when it was never stored or
 * when it is owned by someone else than `options.userId`.
 */
export async function getTeamRunByRunId(
  db: Db,
  runId: string,
  options: TeamRunOwnerOptions = {},
): Promise<TeamRun | null> {
  const [row] = await db
    .select()
    .from(teamRuns)
    .where(and(eq(teamRuns.runId, runId), ownerCondition(options)))
    .limit(1);
  return row ? toTeamRun(row) : null;
}

/** Lists runs newest first, capped by `limit`, optionally scoped to an owner. */
export function listTeamRuns(db: Db, options?: ListTeamRunsOptions): Promise<TeamRun[]>;
/**
 * Positional limit form, kept only so callers that predate the owner model keep
 * compiling while the routes are tightened.
 *
 * @deprecated pass `{ limit }` (and `{ userId }` where ownership matters).
 */
export function listTeamRuns(db: Db, limit?: number): Promise<TeamRun[]>;
export async function listTeamRuns(
  db: Db,
  options: ListTeamRunsOptions | number = {},
): Promise<TeamRun[]> {
  const normalized: ListTeamRunsOptions =
    typeof options === "number" ? { limit: options } : options;
  const rows = await db
    .select()
    .from(teamRuns)
    .where(ownerCondition(normalized))
    .orderBy(desc(teamRuns.createdAt))
    .limit(normalized.limit ?? 30);
  return rows.map(toTeamRun);
}

/**
 * Appends a human gate decision to a stored run.
 *
 * The run's audit document is the source of truth: we re-validate it, append the
 * outcome, and derive the new status from it. A `final` approval on a halted run
 * resumes it to `completed`; a rejection keeps it halted. The gate never re-runs
 * the agents — approving is a bookkeeping decision, not a synthesis.
 *
 * The transaction opens with `BEGIN IMMEDIATE` (SQLite's write lock) instead of
 * the Postgres `SELECT … FOR UPDATE`: the read-decide-write of the audit
 * document cannot interleave with another writer.
 *
 * When `options.userId` is passed, a run owned by anyone else (including a
 * null-owner legacy row) is treated as missing: the caller returns null instead
 * of throwing, and the HTTP layer turns that into a 404/403.
 */
export async function appendTeamGate(
  db: Db,
  runId: string,
  outcome: TeamGateOutcome,
  options: TeamRunOwnerOptions = {},
): Promise<TeamRun | null> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select()
        .from(teamRuns)
        .where(and(eq(teamRuns.runId, runId), ownerCondition(options)))
        .limit(1);
      if (!row) return null;

      const result = TeamRunResultSchema.parse({
        ...row.result,
        gates: [...row.result.gates, outcome],
      });
      const status =
        result.status === "halted" && outcome.gate === "final" && outcome.approved
          ? "completed"
          : result.status;

      const [updated] = await tx
        .update(teamRuns)
        .set({ result: { ...result, status }, status })
        .where(eq(teamRuns.runId, runId))
        .returning();
      return updated ? toTeamRun(updated) : null;
    },
    { behavior: "immediate" },
  );
}
