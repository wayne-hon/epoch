import {
  getLatestPortfolioSnapshot,
  listPortfolioSnapshots,
  upsertPortfolioSnapshot,
} from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import {
  LatestPortfolioSnapshotQuerySchema,
  PortfolioSnapshotListQuerySchema,
  PortfolioSnapshotListResponseSchema,
  PortfolioSnapshotResponseSchema,
  UpsertPortfolioSnapshotBodySchema,
} from "../contracts";
import { notFound, unauthorized } from "../lib/errors";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Portfolio snapshot API.
 *
 * A snapshot is the book the `portfolioManager` role reasons about. Writes are
 * upserts keyed by `(asOf, name)`: posting a day again corrects that day instead
 * of appending a duplicate, so the series is one row per book per trading day and
 * the team always reads the newest statement without having to deduplicate.
 *
 * Writes require a session whenever an auth provider is configured (a snapshot is
 * attributable evidence); reads stay public like the rest of the evidence
 * surface. The literal `/latest` route is registered before the collection route
 * so a future parameter route cannot shadow it.
 */

const upsertSnapshotRoute = createRoute({
  method: "post",
  path: "/api/v1/portfolio/snapshots",
  tags: ["portfolio"],
  summary: "Write (or correct) one book's portfolio snapshot for a trading day",
  description:
    '`(asOf, name)` is the natural key: re-posting the same day replaces that snapshot (a corrected close or an amended position) and returns 200; a new day returns 201. `asOf` defaults to today, `name` to "main" and `cash` to 0. `positions` is required — a snapshot that does not say what the book holds is not portfolio evidence.',
  operationId: "upsertPortfolioSnapshot",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: UpsertPortfolioSnapshotBodySchema } },
    },
  },
  responses: {
    201: jsonContent(PortfolioSnapshotResponseSchema, "Created portfolio snapshot"),
    200: jsonContent(PortfolioSnapshotResponseSchema, "Replaced an existing snapshot for that day"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
  },
});

const latestSnapshotRoute = createRoute({
  method: "get",
  path: "/api/v1/portfolio/snapshots/latest",
  tags: ["portfolio"],
  summary: "Newest portfolio snapshot, optionally for one named book",
  description:
    'Returns the snapshot with the highest `asOf` (then the latest write of that day). Without `name` it answers "what is the newest portfolio evidence in this store?" across all books. 404 means there is no snapshot yet — the team then runs with `existingPortfolio = null` and must not invent a weight.',
  operationId: "getLatestPortfolioSnapshot",
  request: { query: LatestPortfolioSnapshotQuerySchema },
  responses: {
    200: jsonContent(PortfolioSnapshotResponseSchema, "Latest portfolio snapshot"),
    400: errorContent("Invalid query"),
    404: errorContent("No portfolio snapshot recorded yet"),
  },
});

const listSnapshotsRoute = createRoute({
  method: "get",
  path: "/api/v1/portfolio/snapshots",
  tags: ["portfolio"],
  summary: "List portfolio snapshots, newest first",
  operationId: "listPortfolioSnapshots",
  request: { query: PortfolioSnapshotListQuerySchema },
  responses: {
    200: jsonContent(PortfolioSnapshotListResponseSchema, "Portfolio snapshots"),
    400: errorContent("Invalid query"),
  },
});

/** Today as a canonical UTC trading day (`YYYY-MM-DD`). */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function registerPortfolioRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // Mutations create attributable evidence; reads stay public. Same policy as the
  // paper book: a null `auth` (tests/local demo) means "no provider, no gate".
  app.use("/api/v1/portfolio/*", async (c, next) => {
    if (c.req.method !== "GET" && !c.get("user") && c.get("auth") !== null) {
      throw unauthorized("Sign in to modify portfolio evidence");
    }
    await next();
  });

  return app
    .openapi(upsertSnapshotRoute, async (c) => {
      const body = c.req.valid("json");
      const result = await upsertPortfolioSnapshot(c.get("db"), {
        ...body,
        asOf: body.asOf ?? todayUtc(),
      });
      if (result.created) return c.json({ snapshot: result.snapshot }, 201);
      return c.json({ snapshot: result.snapshot }, 200);
    })
    .openapi(latestSnapshotRoute, async (c) => {
      const { name } = c.req.valid("query");
      const snapshot = await getLatestPortfolioSnapshot(c.get("db"), name ? { name } : {});
      if (!snapshot) {
        throw notFound(
          name
            ? `No portfolio snapshot recorded for "${name}"`
            : "No portfolio snapshot has been recorded yet",
        );
      }
      return c.json({ snapshot }, 200);
    })
    .openapi(listSnapshotsRoute, async (c) => {
      const { limit } = c.req.valid("query");
      const snapshots = await listPortfolioSnapshots(c.get("db"), limit);
      return c.json({ snapshots }, 200);
    });
}
