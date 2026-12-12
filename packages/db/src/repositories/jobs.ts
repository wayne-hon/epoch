import { desc, eq, sql } from "drizzle-orm";
import { jobRuns, jobState } from "../schema/jobs";
import type { Db } from "../types";

/** Lifecycle status of one run. */
export type JobRunStatus = "running" | "ok" | "failed" | "skipped";
/** What started the run. */
export type JobTrigger = "schedule" | "manual" | "catch-up";

export interface JobRunRow {
  id: string;
  jobId: string;
  trigger: string;
  status: string;
  dataDate: string | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  exitCode: number | null;
  summary: string | null;
  error: string | null;
  outputTail: string | null;
}

export interface JobStateRow {
  jobId: string;
  lastStatus: string | null;
  lastStartedAt: number | null;
  lastFinishedAt: number | null;
  lastDataDate: string | null;
  lastError: string | null;
  nextDueAt: number | null;
}

/** Insert a `running` row before the job starts (the scheduler uses it as a lock). */
export async function startJobRun(
  db: Db,
  input: {
    id: string;
    jobId: string;
    trigger: JobTrigger;
    startedAt: number;
    dataDate?: string | null;
  },
): Promise<void> {
  await db.insert(jobRuns).values({
    id: input.id,
    jobId: input.jobId,
    trigger: input.trigger,
    status: "running",
    dataDate: input.dataDate ?? null,
    startedAt: input.startedAt,
  });
  await db
    .insert(jobState)
    .values({
      jobId: input.jobId,
      lastStatus: "running",
      lastStartedAt: input.startedAt,
    })
    .onConflictDoUpdate({
      target: jobState.jobId,
      set: { lastStatus: "running", lastStartedAt: input.startedAt },
    });
}

/** Close a run row and mirror the outcome into `job_state`. */
export async function finishJobRun(
  db: Db,
  input: {
    id: string;
    jobId: string;
    status: Exclude<JobRunStatus, "running">;
    finishedAt: number;
    exitCode: number | null;
    summary?: string | null;
    error?: string | null;
    outputTail?: string | null;
    dataDate?: string | null;
    nextDueAt?: number | null;
  },
): Promise<void> {
  await db
    .update(jobRuns)
    .set({
      status: input.status,
      finishedAt: input.finishedAt,
      durationMs: input.finishedAt - (await runStartedAt(db, input.id)),
      exitCode: input.exitCode,
      summary: input.summary ?? null,
      error: input.error ?? null,
      outputTail: input.outputTail ?? null,
      dataDate: input.dataDate ?? null,
    })
    .where(eq(jobRuns.id, input.id));

  await db
    .insert(jobState)
    .values({
      jobId: input.jobId,
      lastStatus: input.status,
      lastFinishedAt: input.finishedAt,
      lastDataDate: input.dataDate ?? null,
      lastError: input.error ?? null,
      nextDueAt: input.nextDueAt ?? null,
    })
    .onConflictDoUpdate({
      target: jobState.jobId,
      set: {
        lastStatus: input.status,
        lastFinishedAt: input.finishedAt,
        lastDataDate: input.dataDate ?? null,
        lastError: input.error ?? null,
        nextDueAt: input.nextDueAt ?? null,
      },
    });
}

async function runStartedAt(db: Db, id: string): Promise<number> {
  const rows = await db
    .select({ startedAt: jobRuns.startedAt })
    .from(jobRuns)
    .where(eq(jobRuns.id, id))
    .limit(1);
  return rows[0]?.startedAt ?? Date.now();
}

/** Recent runs, newest first; optionally filtered to one job. */
export async function listJobRuns(
  db: Db,
  options: { jobId?: string; limit?: number } = {},
): Promise<JobRunRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
  const query = db.select().from(jobRuns).orderBy(desc(jobRuns.startedAt)).limit(limit);
  if (options.jobId === undefined) return query;
  return db
    .select()
    .from(jobRuns)
    .where(eq(jobRuns.jobId, options.jobId))
    .orderBy(desc(jobRuns.startedAt))
    .limit(limit);
}

export async function listJobStates(db: Db): Promise<JobStateRow[]> {
  return db.select().from(jobState).orderBy(jobState.jobId);
}

/** True when the job already has a run in progress (single-flight lock). */
export async function hasRunningJob(db: Db, jobId: string): Promise<boolean> {
  const rows = await db
    .select({ id: jobRuns.id })
    .from(jobRuns)
    .where(sql`${jobRuns.jobId} = ${jobId} AND ${jobRuns.status} = 'running'`)
    .limit(1);
  return rows.length > 0;
}

/** Mark stale `running` rows as failed (a crashed worker leaves them behind). */
export async function reapStaleJobRuns(
  db: Db,
  options: { olderThanMs: number; now?: number },
): Promise<number> {
  const now = options.now ?? Date.now();
  const cutoff = now - options.olderThanMs;
  const stale = await db
    .select({ id: jobRuns.id, jobId: jobRuns.jobId })
    .from(jobRuns)
    .where(sql`${jobRuns.status} = 'running' AND ${jobRuns.startedAt} < ${cutoff}`);
  for (const row of stale) {
    await db
      .update(jobRuns)
      .set({
        status: "failed",
        finishedAt: now,
        durationMs: now - cutoff,
        error: "worker stopped before the run finished (reaped)",
      })
      .where(eq(jobRuns.id, row.id));
    await db
      .update(jobState)
      .set({ lastStatus: "failed", lastError: "worker stopped before the run finished (reaped)" })
      .where(eq(jobState.jobId, row.jobId));
  }
  return stale.length;
}
