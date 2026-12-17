import { findAgentSession } from "@epoch/db";
import { editMemory, memories, memoryEdit, recallLimit } from "../agent/memory";
import { registerAutomationRoutes } from "./agent/automations";
import { registerEventRoutes } from "./agent/events";
import { registerPresetRoutes } from "./agent/presets";
import { registerSessionRoutes } from "./agent/sessions";
import { requireUserId } from "./agent/shared";
import { registerTeamRoutes } from "./agent/team";
import { registerUsageRoutes } from "./agent/usage";
import type { ApiApp, Schema } from "./types";

/**
 * Agent domain entry point.
 *
 * The surface splits into four modules grouped by responsibility:
 * - `agent/sessions.ts` — session CRUD, prompt/steer/follow-up, abort, compaction
 * - `agent/usage.ts` — token usage aggregated per session (rebuilt from stored messages)
 * - `agent/team.ts` — persisted adversarial research-team runs and human gates
 * - `agent/events.ts` — the live SSE stream (raw, not an OpenAPI route)
 *
 * Shared wire schemas and DTO mappers live in `agent/dto.ts`, the service/auth
 * guards in `agent/shared.ts`. Registration order is preserved because the SSE
 * stream is registered last, exactly as before the split.
 */
export function registerAgentRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  const withAutomations = registerAutomationRoutes(app);
  const path = "/api/v1/agent/sessions/:id/memories";
  app.get(path, async (c) => {
    const owner = requireUserId(c.get("auth"), c.get("user"));
    c.header("Cache-Control", "private, no-store");
    if (!owner) return c.json({ error: "Sign in required" }, 401);
    const id = c.req.param("id");
    if (!id) return c.json({ error: "Missing session" }, 400);
    if ((await findAgentSession(c.get("db"), id))?.userId !== owner)
      return c.json({ error: "Not found" }, 404);
    return c.json({ items: await memories(c.get("db"), owner, id), recallLimit });
  });
  app.post(path, async (c) => {
    const owner = requireUserId(c.get("auth"), c.get("user"));
    if (!owner) return c.json({ error: "Sign in required" }, 401);
    const id = c.req.param("id");
    if (!id) return c.json({ error: "Missing session" }, 400);
    if ((await findAgentSession(c.get("db"), id))?.userId !== owner)
      return c.json({ error: "Not found" }, 404);
    if (!c.req.header("content-type")?.startsWith("application/json"))
      return c.json({ error: "JSON required" }, 415);
    const input = memoryEdit.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "Invalid memory" }, 400);
    try {
      const rows = await editMemory(c.get("db"), owner, id, input.data);
      if (!rows.length) return c.json({ error: "Conflict" }, 409);
      return c.json({ ok: true });
    } catch (error) {
      if (
        /UNIQUE constraint/i.test(String(error instanceof Error ? (error.cause ?? error) : error))
      )
        return c.json({ error: "Duplicate" }, 409);
      throw error;
    }
  });
  const withPresets = registerPresetRoutes(withAutomations);
  const withSessions = registerSessionRoutes(withPresets);
  const withUsage = registerUsageRoutes(withSessions);
  const withTeam = registerTeamRoutes(withUsage);
  return registerEventRoutes(withTeam);
}
