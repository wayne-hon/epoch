import { findAgentAutomation } from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  createAutomation,
  listAutomations,
  removeAutomation,
  runAutomationNow,
  toAutomationDto,
  updateAutomation,
} from "../../automations/service";
import {
  AutomationBodySchema,
  AutomationListSchema,
  AutomationParamsSchema,
  AutomationRunResultSchema,
  AutomationSchema,
} from "../../contracts/automations";
import { notFound } from "../../lib/errors";
import { errorContent, jsonContent } from "../shared";
import type { ApiApp, Schema } from "../types";
import { requireService, requireUserId } from "./shared";

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/automations",
  tags: ["agent"],
  summary: "List agent automations (daily schedules and market-condition triggers)",
  operationId: "listAgentAutomations",
  responses: {
    200: jsonContent(AutomationListSchema, "Automations"),
    401: errorContent("Authentication required"),
  },
});

const createAutomationRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/automations",
  tags: ["agent"],
  summary: "Create a daily or condition-triggered agent automation",
  description:
    "`kind=schedule` requires `schedule.time` (local HH:MM) and fires at most once per day; `kind=condition` requires a symbol and a price/change-percent threshold and fires on the rising edge only. A trigger starts an agent session with this prompt and preset.",
  operationId: "createAgentAutomation",
  request: {
    body: { required: true, content: { "application/json": { schema: AutomationBodySchema } } },
  },
  responses: {
    201: jsonContent(z.object({ automation: AutomationSchema }), "Created automation"),
    400: errorContent("Invalid body or missing schedule/condition"),
    401: errorContent("Authentication required"),
  },
});

const updateAutomationRoute = createRoute({
  method: "put",
  path: "/api/v1/agent/automations/{id}",
  tags: ["agent"],
  summary: "Update an agent automation",
  operationId: "updateAgentAutomation",
  request: {
    params: AutomationParamsSchema,
    body: {
      required: true,
      content: { "application/json": { schema: AutomationBodySchema.partial() } },
    },
  },
  responses: {
    200: jsonContent(z.object({ automation: AutomationSchema }), "Updated automation"),
    400: errorContent("Invalid body or missing schedule/condition"),
    401: errorContent("Authentication required"),
    404: errorContent("Automation not found"),
  },
});

const deleteAutomationRoute = createRoute({
  method: "delete",
  path: "/api/v1/agent/automations/{id}",
  tags: ["agent"],
  summary: "Delete an agent automation",
  operationId: "deleteAgentAutomation",
  request: { params: AutomationParamsSchema },
  responses: {
    200: jsonContent(z.object({ deleted: z.literal(true) }), "Deleted"),
    401: errorContent("Authentication required"),
    404: errorContent("Automation not found"),
  },
});

const runAutomationRoute = createRoute({
  method: "post",
  path: "/api/v1/agent/automations/{id}/run",
  tags: ["agent"],
  summary: "Run an automation immediately (creates an agent session)",
  operationId: "runAgentAutomation",
  request: { params: AutomationParamsSchema },
  responses: {
    201: jsonContent(AutomationRunResultSchema, "Automation triggered"),
    401: errorContent("Authentication required"),
    404: errorContent("Automation not found"),
    503: errorContent("Agent is not configured"),
  },
});

export function registerAutomationRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(listRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      return c.json({ automations: await listAutomations(c.get("db"), userId) }, 200);
    })
    .openapi(createAutomationRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const automation = await createAutomation(c.get("db"), userId, c.req.valid("json"));
      return c.json({ automation }, 201);
    })
    .openapi(updateAutomationRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const automation = await updateAutomation(
        c.get("db"),
        userId,
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.json({ automation }, 200);
    })
    .openapi(deleteAutomationRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      await removeAutomation(c.get("db"), userId, c.req.valid("param").id);
      return c.json({ deleted: true as const }, 200);
    })
    .openapi(runAutomationRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const agent = requireService(c);
      const id = c.req.valid("param").id;
      const { sessionId } = await runAutomationNow({ db: c.get("db"), agent }, userId, id);
      const updated = await findAgentAutomation(c.get("db"), id);
      if (updated === null) throw notFound(`Unknown automation "${id}"`);
      return c.json({ automation: toAutomationDto(updated), sessionId }, 201);
    });
}
