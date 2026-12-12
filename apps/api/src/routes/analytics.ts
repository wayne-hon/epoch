import { createRoute } from "@hono/zod-openapi";
import {
  AlphaDecayQuerySchema,
  AlphaDecayResponseSchema,
  AttributionQuerySchema,
  AttributionResponseSchema,
} from "../contracts";
import { notFound, unauthorized } from "../lib/errors";
import { resolveLocale } from "../lib/i18n";
import { computeAlphaDecay, computeAttribution } from "../services/analytics";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * L5 analytics read surface.
 *
 * Two independent endpoints, deliberately not one combined report: a missing
 * benchmark or portfolio book must not take down the Alpha-decay monitor, and a
 * short NAV series must not fake an attribution. Both responses share the
 * `{ status, data?, note?, warnings[] }` envelope where `unavailable` means "the
 * evidence is not there", never "the return was zero".
 *
 * Reading is gated like the audit ledger: a session when an auth provider is
 * configured, trusted when there is none (`auth: null` local/demo/test boots).
 * Attribution names an account and its strategy performance, so it is treated
 * as privileged rather than public evidence. There are no write endpoints —
 * both reports are computed on read from stored rows.
 */

const analyticsReader = {
  /** Session when auth exists, trusted when it does not — mirrors `/api/v1/audit`. */
  require(c: { get: { (key: "user"): { id: string } | null; (key: "auth"): unknown } }): void {
    if (c.get("user")) return;
    if (c.get("auth") === null) return;
    throw unauthorized("Sign in to read attribution analytics");
  },
};

const attributionRoute = createRoute({
  method: "get",
  path: "/api/v1/analytics/attribution",
  tags: ["analytics"],
  summary: "Approximate Brinson attribution for a paper account",
  description:
    "Reads the account's recent daily NAV series (`paper_nav`), the latest portfolio snapshot (preferring the derived `paper:<accountId>` book, falling back to the newest book with a warning) and the benchmark index's stored daily closes, then decomposes the window's active return into allocation / selection / interaction using `@epoch/quant`'s `brinsonAttribution`. **This is an approximate, symbol-level Brinson decomposition, not standard Brinson**: the store holds no index constituents, so benchmark weights are an equal-weight proxy over the priced holdings (cash has benchmark weight 0) and every segment's benchmark return is the index period return; `method` and its `caveats` say so in every `ok` response. Returns `200` with `status: \"unavailable\"` and a `note` when there is not enough evidence (fewer than 20 NAV observations, no snapshot/holdings, missing/not-an-index benchmark, no benchmark closes) instead of fabricating a 0% attribution. A partial decomposition (a held name without a weight or a close) is still `ok` but leaves `residual`/`consistent` `null` and lists the skipped symbols in `coverage`/`warnings`. Returns `404` when the paper account does not exist and `401` when auth is configured and no session is present.",
  operationId: "getAttribution",
  request: { query: AttributionQuerySchema },
  responses: {
    200: jsonContent(
      AttributionResponseSchema,
      "Attribution report, or an explicit unavailable note",
    ),
    400: errorContent("Invalid query"),
    401: errorContent("Authentication required"),
    404: errorContent("Paper account not found"),
  },
});

const alphaDecayRoute = createRoute({
  method: "get",
  path: "/api/v1/analytics/alpha-decay",
  tags: ["analytics"],
  summary: "Rolling Sharpe Alpha-decay status for a paper account",
  description:
    "Turns the account's daily NAV series into daily returns, then into a rolling 20-day annualised Sharpe series (√252), and feeds it to `@epoch/quant`'s `alphaDecay` with the trailing-window peak as the reference. The verdict is `ok` / `decay` (ratio ≤ 50%, deweight) / `halt` (ratio ≤ 30%, downgrade) plus the thresholds and reasons that produced it. With fewer than `window` rolling observations the response stays `ok` but reports `sufficient: false` — a short sample is not evidence of health. Returns `200` with `status: \"unavailable\"` and a note when the account has fewer than 20 NAV observations (or not enough for one rolling window) rather than a fake zero; `404` for an unknown account and `401` when auth is configured and no session is present.",
  operationId: "getAlphaDecay",
  request: { query: AlphaDecayQuerySchema },
  responses: {
    200: jsonContent(
      AlphaDecayResponseSchema,
      "Alpha-decay report, or an explicit unavailable note",
    ),
    400: errorContent("Invalid query"),
    401: errorContent("Authentication required"),
    404: errorContent("Paper account not found"),
  },
});

export function registerAnalyticsRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(attributionRoute, async (c) => {
      analyticsReader.require(c);
      const query = c.req.valid("query");
      const report = await computeAttribution(c.get("db"), query, resolveLocale(c));
      if (!report) throw notFound(`Paper account ${query.accountId} not found`);
      return c.json(report, 200);
    })
    .openapi(alphaDecayRoute, async (c) => {
      analyticsReader.require(c);
      const query = c.req.valid("query");
      const report = await computeAlphaDecay(c.get("db"), query, resolveLocale(c));
      if (!report) throw notFound(`Paper account ${query.accountId} not found`);
      return c.json(report, 200);
    });
}
