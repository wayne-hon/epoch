import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import { errorContent, jsonContent } from "../shared";
import type { ApiApp, Schema } from "../types";
import {
  AgentSessionDetailSchema,
  AgentSessionListSchema,
  AgentSessionSchema,
  CreateSessionSchema,
  PromptBodySchema,
  SessionParamsSchema,
  toSessionDto,
} from "./dto";
import { requireService, requireUserId } from "./shared";

const createSessionRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/sessions",
  tags: ["agent"],
  summary: "Create a research-agent session",
  operationId: "createAgentSession",
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: CreateSessionSchema } },
    },
  },
  responses: {
    201: jsonContent(z.object({ session: AgentSessionSchema }), "Created session"),
    401: errorContent("Authentication required"),
    503: errorContent("Agent is not configured"),
  },
});

const listSessionsRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/sessions",
  tags: ["agent"],
  summary: "List the signed-in user's agent sessions",
  operationId: "listAgentSessions",
  responses: {
    200: jsonContent(AgentSessionListSchema, "Sessions"),
    401: errorContent("Authentication required"),
    503: errorContent("Agent is not configured"),
  },
});

const getSessionRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/sessions/{id}",
  tags: ["agent"],
  summary: "Session transcript and running state",
  operationId: "getAgentSession",
  request: { params: SessionParamsSchema },
  responses: {
    200: jsonContent(AgentSessionDetailSchema, "Session"),
    401: errorContent("Authentication required"),
    403: errorContent("Not the owner"),
    404: errorContent("Session not found"),
    503: errorContent("Agent is not configured"),
  },
});

const promptRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/sessions/{id}/messages",
  tags: ["agent"],
  summary: "Start a run, or steer/follow up on the active run",
  operationId: "promptAgentSession",
  request: {
    params: SessionParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: PromptBodySchema } },
    },
  },
  responses: {
    202: jsonContent(
      z.object({ accepted: z.literal(true), mode: z.enum(["prompt", "steer", "followUp"]) }),
      "Accepted",
    ),
    401: errorContent("Authentication required"),
    409: errorContent("Agent busy or idle"),
    404: errorContent("Session not found"),
    429: errorContent(
      "Token budget exhausted (code BUDGET_EXCEEDED; details carry limit/used/remaining)",
    ),
  },
});

const abortRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/sessions/{id}/abort",
  tags: ["agent"],
  summary: "Abort the active run",
  operationId: "abortAgentSession",
  request: { params: SessionParamsSchema },
  responses: {
    200: jsonContent(z.object({ aborted: z.literal(true) }), "Aborted"),
    401: errorContent("Authentication required"),
    404: errorContent("Session not found"),
  },
});

const compactRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/sessions/{id}/compact",
  tags: ["agent"],
  summary: "Compact older context into a summary",
  operationId: "compactAgentSession",
  request: { params: SessionParamsSchema },
  responses: {
    200: jsonContent(
      z.object({
        compacted: z.boolean(),
        summary: z.string().optional(),
        tokensBefore: z.number().optional(),
      }),
      "Compaction result",
    ),
    401: errorContent("Authentication required"),
    409: errorContent("Agent busy"),
  },
});

/**
 * Session CRUD, prompt/steer/follow-up, abort and compaction.
 *
 * The live event stream is a raw SSE route and lives in `events.ts`; every
 * handler here is a plain JSON OpenAPI route.
 */
export function registerSessionRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(createSessionRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const service = requireService(c);
      const body = c.req.valid("json");
      const session = await service.createSession({
        userId,
        presetId: body.presetId ?? null,
        title: body?.title,
      });
      return c.json({ session: toSessionDto(session) }, 201);
    })
    .openapi(listSessionsRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const service = requireService(c);
      const sessions = await service.listSessions(userId);
      return c.json({ sessions: sessions.map(toSessionDto) }, 200);
    })
    .openapi(getSessionRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const service = requireService(c);
      const { id } = c.req.valid("param");
      const view = await service.getSession(id, userId);
      return c.json(
        {
          ...toSessionDto(view),
          running: view.running,
          messages: view.messages,
          budget: view.budget,
        },
        200,
      );
    })
    .openapi(promptRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const service = requireService(c);
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const result = await service.prompt(id, body.text, body.mode, userId);
      return c.json(result, 202);
    })
    .openapi(abortRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const service = requireService(c);
      const { id } = c.req.valid("param");
      await service.abort(id, userId);
      return c.json({ aborted: true as const }, 200);
    })
    .openapi(compactRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const service = requireService(c);
      const { id } = c.req.valid("param");
      const result = await service.compact(id, userId);
      return c.json(
        result
          ? { compacted: true, summary: result.summary, tokensBefore: result.tokensBefore }
          : { compacted: false },
        200,
      );
    });
}
