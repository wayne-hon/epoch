import {
  addSymbolsToWatchlist,
  createWatchlist,
  findWatchlistById,
  getFeaturedWatchlist,
  getUserWatchlists,
  getWatchlistById,
  removeSymbolFromWatchlist,
} from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  AddWatchlistItemSchema,
  CreateWatchlistSchema,
  MarketQuerySchema,
  WatchlistCollectionSchema,
  WatchlistSchema,
} from "../contracts";
import { forbidden, notFound, unauthorized } from "../lib/errors";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/watchlists",
  tags: ["watchlists"],
  summary: "The signed-in user's watchlists, or the featured list for visitors",
  operationId: "listWatchlists",
  request: { query: MarketQuerySchema },
  responses: {
    200: jsonContent(WatchlistCollectionSchema, "Watchlists"),
  },
});

const createRouteDefinition = createRoute({
  method: "post",
  path: "/api/v1/watchlists",
  tags: ["watchlists"],
  summary: "Create a watchlist for the signed-in user",
  operationId: "createWatchlist",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateWatchlistSchema } },
    },
  },
  responses: {
    201: jsonContent(WatchlistSchema, "Created watchlist"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
  },
});

const addItemRoute = createRoute({
  method: "post",
  path: "/api/v1/watchlists/{id}/items",
  tags: ["watchlists"],
  summary: "Add an instrument to a watchlist",
  operationId: "addWatchlistItem",
  request: {
    params: z.object({ id: z.uuid() }),
    body: {
      required: true,
      content: { "application/json": { schema: AddWatchlistItemSchema } },
    },
  },
  responses: {
    200: jsonContent(WatchlistSchema, "Updated watchlist"),
    401: errorContent("Authentication required"),
    403: errorContent("Not the owner"),
    404: errorContent("Watchlist not found"),
  },
});

const removeItemRoute = createRoute({
  method: "delete",
  path: "/api/v1/watchlists/{id}/items/{symbol}",
  tags: ["watchlists"],
  summary: "Remove an instrument from a watchlist",
  operationId: "removeWatchlistItem",
  request: { params: z.object({ id: z.uuid(), symbol: z.string().min(1) }) },
  responses: {
    200: jsonContent(WatchlistSchema, "Updated watchlist"),
    401: errorContent("Authentication required"),
    403: errorContent("Not the owner"),
    404: errorContent("Watchlist not found"),
  },
});

export function registerWatchlistRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(listRoute, async (c) => {
      const db = c.get("db");
      const user = c.get("user");
      if (!user) {
        const { market } = c.req.valid("query");
        const featured = await getFeaturedWatchlist(db, market);
        return c.json({ scope: "featured" as const, watchlists: featured ? [featured] : [] }, 200);
      }
      return c.json(
        { scope: "user" as const, watchlists: await getUserWatchlists(db, user.id) },
        200,
      );
    })
    .openapi(createRouteDefinition, async (c) => {
      const user = c.get("user");
      if (!user) throw unauthorized();
      const body = c.req.valid("json");
      const created = await createWatchlist(c.get("db"), {
        userId: user.id,
        name: body.name,
        market: body.market,
        symbols: body.symbols,
      });
      c.get("cache").invalidate("watchlist");
      return c.json(created, 201);
    })
    .openapi(addItemRoute, async (c) => {
      const user = c.get("user");
      if (!user) throw unauthorized();
      const { id } = c.req.valid("param");
      const { symbol } = c.req.valid("json");

      const watchlist = await findWatchlistById(c.get("db"), id);
      if (!watchlist) throw notFound("Watchlist not found");
      if (watchlist.userId !== user.id) throw forbidden();

      await addSymbolsToWatchlist(c.get("db"), id, [symbol]);
      c.get("cache").invalidate("watchlist");
      const updated = await getWatchlistById(c.get("db"), id);
      if (!updated) throw notFound("Watchlist not found");
      return c.json(updated, 200);
    })
    .openapi(removeItemRoute, async (c) => {
      const user = c.get("user");
      if (!user) throw unauthorized();
      const { id, symbol } = c.req.valid("param");

      const watchlist = await findWatchlistById(c.get("db"), id);
      if (!watchlist) throw notFound("Watchlist not found");
      if (watchlist.userId !== user.id) throw forbidden();

      await removeSymbolFromWatchlist(c.get("db"), id, symbol);
      c.get("cache").invalidate("watchlist");
      const updated = await getWatchlistById(c.get("db"), id);
      if (!updated) throw notFound("Watchlist not found");
      return c.json(updated, 200);
    });
}
