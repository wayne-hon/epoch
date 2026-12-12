import { createRoute } from "@hono/zod-openapi";
import { BacktestRequestSchema, BacktestResultSchema } from "../contracts";
import { executeBacktest } from "../services/backtest";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const runRoute = createRoute({
  method: "post",
  path: "/api/v1/backtests",
  tags: ["backtests"],
  summary: "Run a long-only SMA crossover backtest on stored history",
  operationId: "runBacktest",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: BacktestRequestSchema } },
    },
  },
  responses: {
    200: jsonContent(BacktestResultSchema, "Backtest result"),
    400: errorContent("Invalid request body"),
    404: errorContent("Instrument not found"),
    422: errorContent("Insufficient history"),
  },
});

export function registerBacktestRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app.openapi(runRoute, async (c) => {
    const request = c.req.valid("json");
    const result = await executeBacktest(c.get("db"), request);
    return c.json(result, 200);
  });
}
