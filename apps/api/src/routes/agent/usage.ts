import { createRoute } from "@hono/zod-openapi";
import { errorContent, jsonContent } from "../shared";
import type { ApiApp, Schema } from "../types";
import { AgentUsageQuerySchema, AgentUsageSchema } from "./dto";
import { requireService, requireUserId } from "./shared";

const getUsageRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/usage",
  tags: ["agent"],
  summary: "Token usage per session, with role-attributed spend and recent events",
  description:
    "`sessions`/`totals` are rebuilt on read from the persisted transcript: assistant `usage` where the provider reported it, a character estimate otherwise (`estimated: true`). `byRole` and `events` come from the append-only `agent_usage_events` ledger, so research-team role calls are attributable even though a team run has no session (`runId` instead of `sessionId`). `sessionId` narrows the whole report to one session; without it the caller's spend is covered (their sessions, capped at `limit`, and the team runs they own).",
  operationId: "getAgentUsage",
  request: { query: AgentUsageQuerySchema },
  responses: {
    200: jsonContent(AgentUsageSchema, "Usage by session plus role-attributed totals and events"),
    401: errorContent("Authentication required"),
    403: errorContent("Not the owner"),
    404: errorContent("Session not found"),
    503: errorContent("Agent is not configured"),
  },
});

/**
 * Token usage read model.
 *
 * Two accounting views are served together: the transcript replay (explainable,
 * restart-safe, session-scoped) and the append-only ledger (role-attributed,
 * includes team runs). Both are reads — this endpoint never creates a runtime or
 * writes an accounting row.
 */
export function registerUsageRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app.openapi(getUsageRoute, async (c) => {
    const userId = requireUserId(c.get("auth"), c.get("user"));
    const service = requireService(c);
    const { sessionId, limit } = c.req.valid("query");
    const usage = await service.usage(userId, { sessionId, limit });
    return c.json(usage, 200);
  });
}
