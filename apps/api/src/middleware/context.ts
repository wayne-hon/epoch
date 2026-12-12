import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { AppBindings, AppDependencies } from "../context";

/**
 * Injects the request-scoped dependency container and a request id (honouring
 * an upstream `x-request-id` so traces survive across services).
 */
export function withDependencies(deps: AppDependencies): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const requestId = c.req.header("x-request-id") ?? randomUUID();
    c.set("requestId", requestId);
    c.set("db", deps.db);
    c.set("cache", deps.cache);
    c.set("auth", deps.auth);
    c.set("agent", deps.agent ?? null);
    c.set("config", deps.config);
    c.set("logger", deps.logger.child({ requestId }));
    c.set("user", null);
    c.header("x-request-id", requestId);
    await next();
  };
}

/** Structured access log with latency, emitted after the response is produced. */
export function requestLogger(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const started = performance.now();
    try {
      await next();
    } finally {
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      c.get("logger").info(
        {
          method: c.req.method,
          path: new URL(c.req.url).pathname,
          status: c.res?.status ?? 500,
          durationMs,
        },
        "request",
      );
    }
  };
}
