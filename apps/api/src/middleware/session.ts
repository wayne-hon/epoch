import { toSessionUser } from "@epoch/auth";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../context";

/**
 * Resolves the Better Auth session when a cookie is present.
 *
 * Anonymous traffic (the public dashboard) skips the database round-trip
 * entirely; authenticated routes simply assert `c.get("user")`.
 *
 * The raw Better Auth user is mapped through `toSessionUser` so the context
 * always carries a narrowed platform role (P4): Better Auth types its custom
 * fields as `string`, while the guards compare against `viewer | researcher |
 * approver | executor`. Mapping once here keeps every handler honest.
 */
export function withSession(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const auth = c.get("auth");
    if (auth && c.req.header("cookie")) {
      try {
        const session = await auth.api.getSession({ headers: c.req.raw.headers });
        c.set("user", session?.user ? toSessionUser(session.user) : null);
      } catch (error) {
        c.get("logger").debug({ error }, "session lookup failed");
        c.set("user", null);
      }
    }
    await next();
  };
}
