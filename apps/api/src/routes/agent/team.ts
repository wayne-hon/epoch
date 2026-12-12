import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import { TeamRunStore } from "../../agent/team";
import { HttpError } from "../../lib/errors";
import { enforceRole } from "../../middleware/roles";
import { errorContent, jsonContent } from "../shared";
import type { ApiApp, Schema } from "../types";
import {
  TeamGateBodySchema,
  TeamRunBodySchema,
  TeamRunDetailSchema,
  TeamRunListQuerySchema,
  TeamRunParamsSchema,
  TeamRunResultSchema,
  TeamRunSummarySchema,
  toTeamRunDetail,
  toTeamRunSummary,
} from "./dto";
import { requireService, requireUserId } from "./shared";

const teamRunRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/team/runs",
  tags: ["agent"],
  summary: "Run the adversarial research team once, persist it and return the verdict",
  operationId: "runAgentTeam",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: TeamRunBodySchema } },
    },
  },
  responses: {
    200: jsonContent(
      z.object({
        /** Same document shape as `GET .../{runId}`; the run is persisted first. */
        run: TeamRunSummarySchema.extend({ result: TeamRunResultSchema }),
      }),
      "Persisted team run",
    ),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `researcher` or higher"),
    503: errorContent("Agent is not configured"),
  },
});

const listTeamRunsRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/team/runs",
  tags: ["agent"],
  summary: "List persisted research-team runs, newest first",
  operationId: "listAgentTeamRuns",
  request: { query: TeamRunListQuerySchema },
  responses: {
    200: jsonContent(z.object({ runs: z.array(TeamRunSummarySchema) }), "Team runs"),
    400: errorContent("Invalid query"),
    401: errorContent("Authentication required"),
  },
});

const getTeamRunRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/team/runs/{runId}",
  tags: ["agent"],
  summary: "One persisted team run with its complete audited result document",
  operationId: "getAgentTeamRun",
  request: { params: TeamRunParamsSchema },
  responses: {
    200: jsonContent(z.object({ run: TeamRunDetailSchema }), "Team run"),
    401: errorContent("Authentication required"),
    404: errorContent("Team run not found"),
  },
});

const teamRunGateRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/team/runs/{runId}/gate",
  tags: ["agent"],
  summary: "Append a human gate decision to a persisted team run",
  description:
    "Records the decision in `run.result.gates` (append-only). A `final` approval on a halted run resumes it to `completed`; the gate never re-runs the roles.",
  operationId: "decideAgentTeamGate",
  request: {
    params: TeamRunParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: TeamGateBodySchema } },
    },
  },
  responses: {
    200: jsonContent(z.object({ run: TeamRunDetailSchema }), "Updated team run"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
    403: errorContent("Insufficient role: requires `approver` or higher"),
    404: errorContent("Team run not found"),
  },
});

/**
 * Multi-agent team runs: execute, list, read and gate.
 *
 * A run is persisted before it is returned; the gate endpoint appends a human
 * decision to the stored audit document without re-running the roles.
 */
export function registerTeamRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(teamRunRoute, async (c) => {
      requireUserId(c.get("auth"), c.get("user"));
      // P4: starting a run spends model budget and writes evidence, so it needs
      // `researcher` or higher. A `viewer` observes the team, never convenes it.
      await enforceRole(c, "researcher", { entity: "team_run", action: "team.run.start" });
      const service = requireService(c);
      // A production deployment must not present a scripted demo as research.
      // Only a real provider may run the team there; the demo runner stays a
      // development/test convenience.
      if (service.providerKind === "mock" && process.env.NODE_ENV === "production") {
        throw new HttpError(
          503,
          "AGENT_TEAM_NOT_CONFIGURED",
          "Team runs require a real model provider: set AGENT_PROVIDER=openai and AGENT_API_KEY. The demo provider is only available in development and tests.",
        );
      }
      const body = c.req.valid("json");
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const run = await service.runTeam({
        question: body.question,
        hypothesisId: body.hypothesisId,
        portfolioSnapshotId: body.portfolioSnapshotId,
      });
      // Persist before responding: a team run without its stored audit document
      // is not a result the platform can stand behind, and the gate endpoint
      // below needs the row to append decisions to.
      const stored = await new TeamRunStore(c.get("db")).create({
        question: body.question,
        hypothesisId: body.hypothesisId ?? null,
        result: run,
        userId,
      });
      return c.json({ run: toTeamRunDetail(stored) }, 200);
    })
    .openapi(listTeamRunsRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const { limit } = c.req.valid("query");
      const runs = await new TeamRunStore(c.get("db")).list(limit, userId);
      return c.json({ runs: runs.map(toTeamRunSummary) }, 200);
    })
    .openapi(getTeamRunRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const { runId } = c.req.valid("param");
      // A run owned by somebody else reads as 404: ids stay unprobeable.
      const run = await new TeamRunStore(c.get("db")).find(runId, userId);
      if (!run) throw new HttpError(404, "NOT_FOUND", `Team run "${runId}" not found`);
      return c.json({ run: toTeamRunDetail(run) }, 200);
    })
    .openapi(teamRunGateRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      // P4: appending a human-gate decision is the "human approves" half of the
      // architecture, so it needs `approver` or higher - the researcher who
      // proposed the hypothesis cannot sign it off alone.
      await enforceRole(c, "approver", { entity: "team_run", action: "team.gate" });
      const { runId } = c.req.valid("param");
      // The store appends the decision and re-derives status: a `final` approval
      // on a halted run resumes it to `completed`, a rejection keeps it halted.
      // The roles are never re-run - the gate is a bookkeeping decision.
      const updated = await new TeamRunStore(c.get("db")).appendGate(
        runId,
        c.req.valid("json"),
        userId,
      );
      if (!updated) throw new HttpError(404, "NOT_FOUND", `Team run "${runId}" not found`);
      return c.json({ run: toTeamRunDetail(updated) }, 200);
    });
}
