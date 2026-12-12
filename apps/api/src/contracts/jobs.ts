import { z } from "@hono/zod-openapi";

/** One scheduled job as exposed by the control plane. */
export const JobDefinitionSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    /** `HH:MM` in Asia/Shanghai. */
    at: z.string(),
    /** `daily` | `weekly`. */
    cadence: z.enum(["daily", "weekly"]),
    /** Weekdays only (A-share session days; the vendor has no calendar feed). */
    weekdaysOnly: z.boolean(),
    timeoutMs: z.number().int(),
    /** The script this job runs, e.g. `pnpm --filter @epoch/db ingest:daily`. */
    command: z.string(),
  })
  .openapi("JobDefinition");

export const JobStateSchema = z
  .object({
    jobId: z.string(),
    lastStatus: z.string().nullable(),
    lastStartedAt: z.number().nullable(),
    lastFinishedAt: z.number().nullable(),
    lastDataDate: z.string().nullable(),
    lastError: z.string().nullable(),
    nextDueAt: z.number().nullable(),
  })
  .openapi("JobState");

export const JobRunSchema = z
  .object({
    id: z.string(),
    jobId: z.string(),
    trigger: z.string(),
    status: z.string(),
    dataDate: z.string().nullable(),
    startedAt: z.number(),
    finishedAt: z.number().nullable(),
    durationMs: z.number().nullable(),
    exitCode: z.number().nullable(),
    summary: z.string().nullable(),
    error: z.string().nullable(),
    outputTail: z.string().nullable(),
  })
  .openapi("JobRun");

export const JobRunsResponseSchema = z
  .object({ runs: z.array(JobRunSchema) })
  .openapi("JobRunsResponse");

export const JobsOverviewSchema = z
  .object({
    enabled: z.boolean(),
    definitions: z.array(JobDefinitionSchema),
    states: z.array(JobStateSchema),
    recentRuns: z.array(JobRunSchema),
    generatedAt: z.string(),
  })
  .openapi("JobsOverview");

export const JobRunRequestSchema = z
  .object({
    /** Reserved: `manual` today, kept typed so callers do not invent triggers. */
    note: z.string().optional(),
  })
  .openapi("JobRunRequest");

export const JobRunResponseSchema = z
  .object({
    runId: z.string(),
    jobId: z.string(),
    status: z.enum(["ok", "failed", "skipped"]),
    durationMs: z.number().nullable(),
    dataDate: z.string().nullable(),
    summary: z.string().nullable(),
    error: z.string().nullable(),
    outputTail: z.string().nullable(),
  })
  .openapi("JobRunResponse");

export const JobTriggerResponseSchema = z
  .object({
    jobId: z.string(),
    runId: z.string(),
    /** `running` means accepted and executing in the background; `skipped` = a run is already in flight. */
    status: z.enum(["running", "skipped"]),
  })
  .openapi("JobTriggerResponse");
export type JobsOverview = z.infer<typeof JobsOverviewSchema>;
export type JobRunResponse = z.infer<typeof JobRunResponseSchema>;
