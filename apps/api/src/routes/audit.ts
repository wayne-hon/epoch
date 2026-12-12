import { listAudit } from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { AuditListQuerySchema, AuditListResponseSchema } from "../contracts";
import { unauthorized } from "../lib/errors";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Audit-log read surface.
 *
 * Reading the audit log is a privileged operation, but the platform has no role
 * column yet: "admin or signed in" therefore collapses to "signed in" while an
 * auth provider is configured. The auth-less local/demo boot (`auth: null`,
 * the test harness) stays readable, mirroring how research mutations treat that
 * mode as trusted — a deployment without auth is not a deployment.
 *
 * There is intentionally no write endpoint: rows are appended by the server as
 * a side effect of audited actions (validation, registry writes, transitions).
 */

const listAuditRoute = createRoute({
  method: "get",
  path: "/api/v1/audit",
  tags: ["audit"],
  summary: "List audit entries, newest first",
  description:
    "Reads the append-only audit log. Requires a signed-in session when an auth provider is configured (`auth: null` local/demo boots may read without one). Filter by `entity`, `entityId`, `action` and/or `actorId`; `limit` is capped at 200. There are no write endpoints — entries are appended by audited actions such as `experiment.validate`.",
  operationId: "listAuditEntries",
  request: { query: AuditListQuerySchema },
  responses: {
    200: jsonContent(AuditListResponseSchema, "Audit entries"),
    401: errorContent("Authentication required"),
  },
});

/**
 * Enforces the read rule above: a session when auth exists, trusted when it
 * does not (tests/local demo). Kept local because `/api/v1/audit` is outside the
 * `/api/v1/research/*` middleware that protects research writes.
 */
function requireAuditReader(c: {
  get: {
    (key: "user"): { id: string } | null;
    (key: "auth"): unknown;
  };
}): void {
  if (c.get("user")) return;
  if (c.get("auth") === null) return;
  throw unauthorized("Sign in to read the audit log");
}

export function registerAuditRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app.openapi(listAuditRoute, async (c) => {
    requireAuditReader(c);
    const { entity, entityId, action, actorId, limit, offset } = c.req.valid("query");
    const entries = await listAudit(c.get("db"), {
      entity,
      entityId,
      action,
      actorId,
      limit,
      offset,
    });
    return c.json({ entries }, 200);
  });
}
