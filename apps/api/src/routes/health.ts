import { createRoute } from "@hono/zod-openapi";
import { sql } from "drizzle-orm";
import { HealthSchema } from "../contracts";
import { jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  tags: ["system"],
  summary: "Liveness and dependency health",
  operationId: "getHealth",
  responses: {
    200: jsonContent(HealthSchema, "Service health"),
  },
});

export function registerHealthRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app.openapi(healthRoute, async (c) => {
    let database: "ok" | "unavailable" = "ok";
    try {
      // SQLite (drizzle sqlite-proxy) exposes `run`/`all`/`get`, not `execute`.
      await c.get("db").all(sql`SELECT 1`);
    } catch {
      database = "unavailable";
    }

    return c.json(
      {
        status: database === "ok" ? ("ok" as const) : ("degraded" as const),
        version: c.get("config").version,
        uptimeSeconds: Math.round(process.uptime()),
        database,
        timestamp: new Date().toISOString(),
      },
      200,
    );
  });
}
