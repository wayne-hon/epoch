import { isUserRole, normalizeRole, type UserRole } from "@epoch/auth";
import { appendAudit } from "@epoch/db";
import type { Context, MiddlewareHandler } from "hono";
import type { AppBindings } from "../context";
import { HttpError, unauthorized } from "../lib/errors";

/**
 * Role-based authorisation for the "agent proposes, human approves, execution is
 * separate" architecture (P4).
 *
 * The platform role is a property of the signed-in user (`users.role`), ordered
 * by privilege:
 *
 * ```
 * viewer (0) < researcher (1) < approver (2) < executor (3)
 * ```
 *
 * A guard asks for the *minimum* tier an operation needs. Four rules matter:
 *
 * 1. **`auth: null` boots are trusted.** Local development and the test harness
 *    run without an auth provider at all; every role check is a no-op there so
 *    the demo keeps working. Production *must* configure auth (the role matrix
 *    in `docs/subsystems/roles.md` spells this out).
 * 2. **Missing session means 401, not 403.** When a provider is configured but
 *    the request carries no session, the caller is not "the wrong role", they
 *    are not authenticated; `UNAUTHORIZED` keeps the existing contract.
 * 3. **An absent/unknown role fails closed as `viewer`.** A signed-in account
 *    whose row lacks a valid role (old stub, hand-edited row) gets the least
 *    privilege instead of silently passing as `researcher`.
 * 4. **Every denial is audited.** `auth.role_denied` records the required and
 *    actual role, so "who tried to approve without the approver role" is
 *    answerable after the fact even though the request was refused.
 */

/** Privilege ordering. Higher wins; the exact numbers are irrelevant. */
export const ROLE_RANK: Readonly<Record<UserRole, number>> = Object.freeze({
  viewer: 0,
  researcher: 1,
  approver: 2,
  executor: 3,
});

/** Role assumed when a signed-in user carries no valid `role` value (fail-closed). */
export { FALLBACK_USER_ROLE as FALLBACK_ROLE } from "@epoch/auth";
export type { UserRole };
export { isUserRole, normalizeRole };

/** Effective role of a session user: the declared role, or the least privileged one. */
export function effectiveRole(user: { role?: unknown } | null | undefined): UserRole {
  return normalizeRole(user?.role);
}

export function roleAtLeast(role: UserRole, minimum: UserRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/** What the denial audit row is allowed to say about the attempted operation. */
export interface RoleGuardAudit {
  /** Entity type written to `audit_log.entity`; defaults to `auth`. */
  entity?: string;
  /** Dotted operation name, e.g. `team.gate`; defaults to the HTTP method+path. */
  action?: string;
}

export type RoleGuardContext = Context<AppBindings>;

/**
 * Asserts that the caller may perform an operation requiring `minimum`.
 *
 * Throws `401 UNAUTHORIZED` when a provider is configured but no session exists,
 * and `403 FORBIDDEN_ROLE` (with `required`/`actual` in `details`) when the
 * session's role is below the bar. Writes one `auth.role_denied` audit row
 * before throwing; a failed audit write is logged and never turns a denial into
 * a 500.
 */
export async function enforceRole(
  c: RoleGuardContext,
  minimum: UserRole,
  audit: RoleGuardAudit = {},
): Promise<void> {
  // No provider configured (tests, local demo): trust the environment.
  if (c.get("auth") === null) return;

  const user = c.get("user");
  if (!user) throw unauthorized("Sign in to continue");

  const declared: unknown = (user as { role?: unknown }).role;
  const actual = effectiveRole(user);
  if (roleAtLeast(actual, minimum)) return;

  try {
    await appendAudit(c.get("db"), {
      actorId: user.id,
      action: "auth.role_denied",
      entity: audit.entity ?? "auth",
      entityId: null,
      requestId: c.get("requestId"),
      payload: {
        required: minimum,
        actual,
        declared: isUserRole(declared) ? declared : null,
        operation: audit.action ?? `${c.req.method} ${c.req.path}`,
        method: c.req.method,
        path: c.req.path,
      },
    });
  } catch (error) {
    c.get("logger").warn({ error }, "failed to record auth.role_denied audit entry");
  }

  throw new HttpError(
    403,
    "FORBIDDEN_ROLE",
    `This operation requires the "${minimum}" role or higher; the current user has the "${actual}" role.`,
    { required: minimum, actual },
  );
}

/**
 * Middleware form of {@link enforceRole}.
 *
 * Handy for a whole path prefix (`app.use("/api/v1/research/*", ...)`) or for a
 * method-scoped wrapper at the start of a route module.
 */
export function requireRole(
  minimum: UserRole,
  audit: RoleGuardAudit = {},
): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    await enforceRole(c, minimum, audit);
    await next();
  };
}
