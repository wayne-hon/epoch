import { createRoute } from "@hono/zod-openapi";
import { ScreenerQuerySchema, ScreenerResponseSchema } from "../contracts";
import { queryScreener, resolveScreenerDatasourceClient } from "../services/screener";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Stock screener endpoint (`POST /api/v1/screener/query`).
 *
 * A POST is deliberate even though the operation reads: the filter model is a
 * structured body (not a flat query string) and the universe can depend on the
 * caller's session (the `watchlist` universe). The response is the platform's
 * degradable block: `200` with `status: "unavailable"` for a store with no data,
 * the shared `400` envelope for an unknown field/operator combination.
 *
 * `Cache-Control: no-store` is the honest header here: the result depends on the
 * request body and (for `watchlist`) on the session, so no shared cache may
 * reuse it. The staleness that matters is handled upstream — the interface layer
 * caches the whole-market snapshot for 30s.
 */
const queryRoute = createRoute({
  method: "post",
  path: "/api/v1/screener/query",
  tags: ["screener"],
  summary: "Screen the A-share market with whitelisted filters",
  description:
    'One-pass stock screen over the whole A-share market. `filters` applies every condition together (`AND`); each condition is `{field, op, value, value2?}` with `op` one of `gt`/`gte`/`lt`/`lte`/`between`/`eq`/`in`/`contains`. `field` is a closed whitelist: `symbol`, `name`, `industry`, `board`, `price`, `changePercent`, `amount`, `volume`, `turnoverRate`, `pe`, `pb`, `marketCap`, `floatMarketCap`, `volumeRatio`, `amplitude`, `pct60`, `pctYtd`; range operators accept numeric fields only and `contains` accepts text fields only (`between` is inclusive and requires `value2`). Ratios follow the platform convention (`0.0321` = 3.21%), `volume` is 股, `amount`/`marketCap`/`floatMarketCap` are 元. `sort` orders the rows (`dir` defaults to `desc`; rows with a missing sort value always come last, then `symbol` ascending), `limit` (1-200, default 50) truncates only the returned rows, and `universe` selects the base set: `cn` (the whole market the snapshot prints), `industry:<name>` (locally classified instruments) or `watchlist` (the signed-in user\'s lists, or the featured list for visitors). The live source is the interface-layer capability `quote.all.cn` (one whole-market snapshot); when it is unavailable the engine falls back to stored daily closes and reports `source: "stored"` with the subset it can answer. **A missing field never participates in a condition** (it is neither 0 nor a match), which is why the response reports `fieldsAvailable`; `total` is the universe size before filtering and `matched` the number satisfying every filter. An unknown field/operator, an unparsable universe or an out-of-range limit is the shared 400 envelope.',
  operationId: "screenStocks",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: ScreenerQuerySchema } },
    },
  },
  responses: {
    200: jsonContent(ScreenerResponseSchema, "Screener result (degradable block)"),
    400: errorContent("Invalid filter, operator, sort, limit or universe"),
  },
});

export function registerScreenerRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app.openapi(queryRoute, async (c) => {
    const body = c.req.valid("json");
    // The response depends on the body and possibly on the session: no shared cache.
    c.header("cache-control", "no-store");
    const userId = c.get("user")?.id ?? null;
    return c.json(
      await queryScreener(c.get("db"), body, {
        client: resolveScreenerDatasourceClient(),
        userId,
      }),
      200,
    );
  });
}
