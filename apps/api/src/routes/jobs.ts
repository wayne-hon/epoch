import { listJobRuns, listJobStates } from "@epoch/db";
import { createRoute, z } from "@hono/zod-openapi";
import {
  JobRunRequestSchema,
  JobRunsResponseSchema,
  JobsOverviewSchema,
  JobTriggerResponseSchema,
} from "../contracts";
import { commandOf, JOB_DEFINITIONS } from "../jobs/definitions";
import { getJobsScheduler, nextDueAt } from "../jobs/scheduler";
import { jsonContent, requireOperator } from "./shared";
import type { ApiApp, Schema } from "./types";

const JobIdParams = z.object({ jobId: z.string().min(1) });

const overviewRoute = createRoute({
  method: "get",
  path: "/api/v1/jobs",
  tags: ["system"],
  summary: "Scheduled data jobs: definitions, state, recent runs",
  operationId: "listJobs",
  responses: {
    200: jsonContent(JobsOverviewSchema, "Job registry + ledger"),
  },
});

const runsRoute = createRoute({
  method: "get",
  path: "/api/v1/jobs/runs",
  tags: ["system"],
  summary: "Recent job runs (newest first)",
  operationId: "listJobRuns",
  request: {
    query: z.object({
      jobId: z.string().optional(),
      limit: z.string().optional(),
    }),
  },
  responses: {
    200: jsonContent(JobRunsResponseSchema, "Recent runs"),
  },
});

const triggerRoute = createRoute({
  method: "post",
  path: "/api/v1/jobs/{jobId}/run",
  tags: ["system"],
  summary: "Trigger one job now (runs in the background)",
  operationId: "runJob",
  request: {
    params: JobIdParams,
    body: {
      content: { "application/json": { schema: JobRunRequestSchema } },
      required: false,
    },
  },
  responses: {
    202: jsonContent(JobTriggerResponseSchema, "Accepted"),
    404: jsonContent(JobTriggerResponseSchema, "Unknown job"),
  },
});

export function registerJobsRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  const withOverview = app.openapi(overviewRoute, async (c) => {
    const db = c.get("db");
    const states = await listJobStates(db);
    const recentRuns = await listJobRuns(db, { limit: 20 });
    const now = new Date();
    return c.json(
      {
        enabled: process.env.JOBS_ENABLED !== "0",
        definitions: JOB_DEFINITIONS.map((definition) => ({
          id: definition.id,
          title: definition.title,
          description: definition.description,
          at: definition.schedule.at,
          cadence: definition.schedule.cadence,
          weekdaysOnly: definition.schedule.weekdaysOnly,
          timeoutMs: definition.timeoutMs,
          command: commandOf(definition),
        })),
        states: states.map((state) => {
          const definition = JOB_DEFINITIONS.find((entry) => entry.id === state.jobId);
          return {
            jobId: state.jobId,
            lastStatus: state.lastStatus,
            lastStartedAt: state.lastStartedAt,
            lastFinishedAt: state.lastFinishedAt,
            lastDataDate: state.lastDataDate,
            lastError: state.lastError,
            nextDueAt:
              state.nextDueAt ?? (definition === undefined ? null : nextDueAt(definition, now)),
          };
        }),
        recentRuns,
        generatedAt: now.toISOString(),
      },
      200,
    );
  });

  const withRuns = withOverview.openapi(runsRoute, async (c) => {
    const { jobId, limit } = c.req.valid("query");
    const parsed = limit === undefined ? 50 : Number(limit);
    const runs = await listJobRuns(c.get("db"), {
      jobId,
      limit: Number.isFinite(parsed) && parsed > 0 ? parsed : 50,
    });
    return c.json({ runs }, 200);
  });

  return withRuns.openapi(triggerRoute, async (c) => {
    requireOperator(c.get("auth"), c.get("user"));
    const { jobId } = c.req.valid("param");
    const scheduler = getJobsScheduler();
    if (scheduler === null || scheduler.definitionOf(jobId) === null) {
      return c.json({ runId: "", jobId, status: "skipped" as const }, 404);
    }
    const result = await scheduler.trigger(jobId);
    return c.json({ ...result, jobId }, 202);
  });
}
