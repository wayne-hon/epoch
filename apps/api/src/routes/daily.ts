import { DailyReviewSchema, UpsertDailyReviewInputSchema } from "@epoch/core";
import { getDailyReviewByDate, listDailyReviews, upsertDailyReview } from "@epoch/db";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import { unauthorized } from "../lib/errors";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const DailyReviewResponseSchema = z.object({
  review: DailyReviewSchema.nullable(),
});

const DailyReviewListResponseSchema = z.object({
  reviews: z.array(DailyReviewSchema),
});

const DailyReviewQuerySchema = z.object({
  date: z.iso.date(),
});

const DailyReviewHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/**
 * Daily review = the persisted spine of the pre-market / post-market loop.
 *
 * Reads are public in demo mode (so the daily page renders before sign-in);
 * writes are attributed to a session whenever auth is configured.
 */
function actorOf(c: {
  get: { (key: "user"): { id: string } | null; (key: "auth"): unknown };
}): string | null {
  const user = c.get("user");
  if (user) return user.id;
  if (c.get("auth") === null) return null;
  throw unauthorized("Sign in to save your daily review");
}

const getRoute = createRoute({
  method: "get",
  path: "/api/v1/daily/reviews",
  tags: ["research"],
  summary: "Read the review for one trading day",
  operationId: "getDailyReview",
  request: { query: DailyReviewQuerySchema },
  responses: {
    200: jsonContent(DailyReviewResponseSchema, "Daily review or null"),
  },
});

const putRoute = createRoute({
  method: "put",
  path: "/api/v1/daily/reviews",
  tags: ["research"],
  summary: "Create or update the review for a trading day",
  operationId: "upsertDailyReview",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: UpsertDailyReviewInputSchema } },
    },
  },
  responses: {
    200: jsonContent(DailyReviewResponseSchema, "Saved review"),
    400: errorContent("Invalid body"),
    401: errorContent("Authentication required"),
  },
});

const historyRoute = createRoute({
  method: "get",
  path: "/api/v1/daily/reviews/history",
  tags: ["research"],
  summary: "Recent reviews for the signed-in user (plus shared system rows)",
  operationId: "listDailyReviewHistory",
  request: { query: DailyReviewHistoryQuerySchema },
  responses: {
    200: jsonContent(DailyReviewListResponseSchema, "Review history"),
  },
});

export function registerDailyRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(getRoute, async (c) => {
      const { date } = c.req.valid("query");
      // A review belongs to its author: signed-out readers get null rather than
      // somebody else's notes.
      const user = c.get("user");
      const review = user
        ? await getDailyReviewByDate(c.get("db"), date, { userId: user.id })
        : null;
      return c.json({ review }, 200);
    })
    .openapi(historyRoute, async (c) => {
      const { limit } = c.req.valid("query");
      const user = c.get("user");
      const reviews = await listDailyReviews(c.get("db"), {
        limit,
        ...(user ? { userId: user.id } : {}),
      });
      return c.json({ reviews }, 200);
    })
    .openapi(putRoute, async (c) => {
      const body = c.req.valid("json");
      const actor = actorOf(c);
      // The unique key is (review_date, author_id), so an upsert can only ever
      // replace the caller's own row for that day - no cross-owner pre-check
      // (which would race and mis-detect on shared days).
      const review = await upsertDailyReview(c.get("db"), {
        ...body,
        authorId: actor,
      });
      return c.json({ review }, 200);
    });
}
