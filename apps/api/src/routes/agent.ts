import { registerAutomationRoutes } from "./agent/automations";
import { registerEventRoutes } from "./agent/events";
import { registerPresetRoutes } from "./agent/presets";
import { registerSessionRoutes } from "./agent/sessions";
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
  const withPresets = registerPresetRoutes(withAutomations);
  const withSessions = registerSessionRoutes(withPresets);
  const withUsage = registerUsageRoutes(withSessions);
  const withTeam = registerTeamRoutes(withUsage);
  return registerEventRoutes(withTeam);
}
