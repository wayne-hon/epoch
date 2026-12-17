import { findAgentAutomation } from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import { configure, flowView, subscription } from "../../automations/auction-flow";
import { eventDay } from "../../automations/events";
import { feedCalendar, saveFeed } from "../../automations/feeds";
import {
  createAutomation,
  listAutomations,
  removeAutomation,
  runAutomationNow,
  toAutomationDto,
  updateAutomation,
} from "../../automations/service";
import { systemCatalog } from "../../automations/system";
import {
  AutomationBodySchema,
  AutomationListSchema,
  AutomationParamsSchema,
  AutomationRunResultSchema,
  AutomationSchema,
} from "../../contracts/automations";
import { planInput, savePlan } from "../../jobs/plans";
import { notFound } from "../../lib/errors";
import { effectiveRole, enforceRole, roleAtLeast } from "../../middleware/roles";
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
  summary: "Run an automation immediately in its bound session",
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
  const path = "/api/v1/agent/auction-subscription";
  app.get(path, async (c) => {
    const owner = requireUserId(c.get("auth"), c.get("user"));
    c.header("Cache-Control", "private, no-store");
    return c.json(owner ? await flowView(c.get("db"), owner) : null);
  });
  app.put(path, async (c) => {
    const owner = requireUserId(c.get("auth"), c.get("user"));
    if (!owner) return c.json({ error: "Sign in required" }, 401);
    const parsed = subscription.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || (parsed.data.notify && !process.env.EPOCH_AUCTION_WEBHOOK))
      return c.json({ error: "Invalid configuration" }, 400);
    await configure(c.get("db"), owner, parsed.data, requireService(c));
    return c.json(await flowView(c.get("db"), owner));
  });
  app.get("/api/v1/agent/feed-calendar", async (c) => {
    requireUserId(c.get("auth"), c.get("user"));
    const date = z.iso.date().safeParse(c.req.query("date"));
    if (!date.success) return c.json({ error: "Invalid date" }, 400);
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await feedCalendar(
        c.get("db"),
        date.data,
        !c.get("auth") || roleAtLeast(effectiveRole(c.get("user")), "approver"),
      ),
    );
  });
  app.put("/api/v1/agent/feed-subscriptions", async (c) => {
    await enforceRole(c, "approver");
    const id = await saveFeed(c.get("db"), await c.req.json().catch(() => null));
    if (!id) return c.json({ error: "Invalid subscription or parameters" }, 400);
    return c.json({ id });
  });
  app.get("/api/v1/agent/automation-events", async (c) => {
    const user = requireUserId(c.get("auth"), c.get("user"));
    const d = z.iso.date().safeParse(c.req.query("date"));
    if (!d.success) return c.json({ error: "Invalid date" }, 400);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      ...(await eventDay(c.get("db"), user, d.data)),
      canEdit: !c.get("auth") || roleAtLeast(effectiveRole(c.get("user")), "approver"),
    });
  });
  app.put("/api/v1/agent/system-plans", async (c) => {
    await enforceRole(c, "approver");
    const db = c.get("db");
    const parsed = planInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid plan" }, 400);
    const p = parsed.data;
    const tasks = await systemCatalog(db, []);
    const base = tasks.find((t) => t.id === (p.id ?? p.template));
    if (!base || base.template !== p.template || !base.available)
      return c.json({ error: "Unavailable" }, 400);
    if (base.schedule.cadence === "background") {
      if (!p.id || p.at || (p.seconds !== undefined && !base.seconds))
        return c.json({ error: "Fixed schedule" }, 400);
    } else if (
      !p.at ||
      p.seconds ||
      tasks.some((t) => t.template === p.template && t.id !== p.id && t.schedule.at === p.at)
    )
      return c.json({ error: "Invalid or duplicate schedule" }, 400);
    return c.json({ id: await savePlan(db, p) });
  });
  return app
    .openapi(listRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      return c.json({ automations: await listAutomations(c.get("db"), userId) }, 200);
    })
    .openapi(createAutomationRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const automation = await createAutomation(
        c.get("db"),
        userId,
        c.req.valid("json"),
        requireService(c),
      );
      return c.json({ automation }, 201);
    })
    .openapi(updateAutomationRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const automation = await updateAutomation(
        c.get("db"),
        userId,
        c.req.valid("param").id,
        c.req.valid("json"),
        requireService(c),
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
