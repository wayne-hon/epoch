import type { Auth, SessionUser } from "@epoch/auth";
import type { AgentService } from "../../agent/service";
import { HttpError, unauthorized } from "../../lib/errors";

/**
 * The slice of the Hono request context the shared guards read.
 *
 * Narrowing the context here keeps the guards independent of the concrete
 * `OpenAPIHono` instantiation each handler receives.
 */
export type AgentGuardContext = { get: (key: "agent") => AgentService | null };

/**
 * Guards shared by every agent route.
 *
 * `requireService` fails with a configuration hint instead of a generic 500:
 * without a provider the agent surface is unavailable while the rest of the API
 * keeps serving market data.
 */
export function requireService(c: AgentGuardContext): AgentService {
  const agent = c.get("agent");
  if (!agent) {
    throw new HttpError(
      503,
      "AGENT_DISABLED",
      "Agent runtime is not configured. Configure a provider (AGENT_PROVIDER, and AGENT_API_KEY for a real model) to use the agent and the research team.",
    );
  }
  return agent;
}

/**
 * Resolves the caller's user id.
 *
 * When authentication is configured (`auth !== null`) every agent endpoint
 * requires a session: anonymous access is allowed only when the whole auth
 * layer is disabled (local development and tests). Sessions stay isolated by
 * user id either way.
 */
export function requireUserId(auth: Auth | null, user: SessionUser | null): string | null {
  if (!auth) return null;
  if (!user) throw unauthorized("Sign in to use the research agent");
  return user.id;
}
