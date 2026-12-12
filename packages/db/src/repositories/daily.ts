import {
  type DailyReview,
  type UpsertDailyReviewInput,
  UpsertDailyReviewInputSchema,
} from "@epoch/core";
import { and, desc, eq, isNull } from "drizzle-orm";
import { type DailyReviewRow, dailyReviews } from "../schema/daily";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for the daily pre-market / post-market workflow.
 *
 * `(reviewDate, authorId)` is the natural key: `upsertDailyReview` writes one
 * row per owner per trading day and replaces the plan/review content on
 * conflict, so reloading the form and saving again is idempotent. Two users
 * reviewing the same day keep their own rows instead of overwriting each other.
 * Writes are validated with the `@epoch/core` zod contract before touching the
 * database.
 *
 * Ownership lives in the historical `author_id` column. A null-owner row (a
 * "system" row: an anonymous demo write, or a review predating ownership) is
 * not private, so owner-scoped reads expose it as a fallback, and a user's own
 * row for the same day shadows it instead of duplicating the date.
 *
 * SQLite note: a unique index treats NULLs as distinct, so `ON CONFLICT` alone
 * cannot make the ownerless row unique per day. The upsert therefore resolves
 * the target row explicitly inside a `BEGIN IMMEDIATE` transaction
 * (`SELECT … THEN UPDATE/INSERT`); the unique index remains the backstop for
 * owner rows. Reads without an owner scope keep their legacy "any row"
 * behaviour for admin and backfill callers.
 */

/** Owner filter shared by the daily-review reads. */
export interface DailyReviewOwnerOptions {
  /**
   * When set, reads are scoped to this user: their own review plus the ownerless
   * "system" rows, with their own row shadowing the system row of the same day.
   * Omit (or pass null) for the legacy admin lookup, which sees every owner.
   */
  userId?: string | null;
}

/** Options for {@link listDailyReviews}. */
export interface ListDailyReviewsOptions extends DailyReviewOwnerOptions {
  /** Maximum number of rows returned; defaults to 30. */
  limit?: number;
  /** Rows to skip for pagination; defaults to 0. */
  offset?: number;
}

/** Maps the row's `plan_json` / `review_json` columns onto the core contract. */
function toDailyReview(row: DailyReviewRow): DailyReview {
  return {
    id: row.id,
    reviewDate: row.reviewDate,
    market: row.market,
    plan: row.planJson,
    review: row.reviewJson,
    authorId: row.authorId,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

/**
 * Creates or replaces one owner's review for one date.
 *
 * The `(review_date, author_id)` unique index is the conflict target for owner
 * rows. Because SQLite allows unlimited NULL `author_id` rows for one date, the
 * repository first looks up the existing row (owner row or the owner-less
 * "system" row) inside a `BEGIN IMMEDIATE` transaction and updates it, which
 * keeps an anonymous write idempotent and preserves its `createdAt`; only a
 * genuinely new day/owner inserts. `updatedAt` is refreshed by the repository
 * (not left to a column default, which an update does not fire).
 */
export async function upsertDailyReview(
  db: Db,
  input: UpsertDailyReviewInput,
): Promise<DailyReview> {
  const review = UpsertDailyReviewInputSchema.parse(input);
  const now = new Date();

  const row = await db.transaction(
    async (tx) => {
      const ownerCondition =
        review.authorId == null
          ? isNull(dailyReviews.authorId)
          : eq(dailyReviews.authorId, review.authorId);
      const [existing] = await tx
        .select({ id: dailyReviews.id })
        .from(dailyReviews)
        .where(and(eq(dailyReviews.reviewDate, review.reviewDate), ownerCondition))
        .limit(1);

      if (existing) {
        const [updated] = await tx
          .update(dailyReviews)
          .set({
            market: review.market,
            planJson: review.plan,
            reviewJson: review.review,
            updatedAt: now,
          })
          .where(eq(dailyReviews.id, existing.id))
          .returning();
        return updated ?? null;
      }

      const [created] = await tx
        .insert(dailyReviews)
        .values({
          reviewDate: review.reviewDate,
          market: review.market,
          planJson: review.plan,
          reviewJson: review.review,
          authorId: review.authorId,
          updatedAt: now,
        })
        .returning();
      return created ?? null;
    },
    { behavior: "immediate" },
  );

  if (!row) throw new Error("Failed to upsert daily review");
  return toDailyReview(row);
}

/**
 * Reads one review for `reviewDate`.
 *
 * With `options.userId` set the read is owner-scoped: the user's own review for
 * the day wins, and the ownerless "system" review of the day is the fallback, so
 * historical/demo rows stay readable without exposing another user's notes.
 * Without an owner scope this is the legacy/admin lookup: since several owners
 * may review the same day, it returns an arbitrary one of those rows — callers
 * that need a specific user's review (and every request-scoped route does) must
 * pass `userId`.
 */
export async function getDailyReviewByDate(
  db: Db,
  reviewDate: string,
  options: DailyReviewOwnerOptions = {},
): Promise<DailyReview | null> {
  if (options.userId == null) {
    // Legacy/admin lookup, deliberately unchanged: no owner filter at all.
    const [row] = await db
      .select()
      .from(dailyReviews)
      .where(eq(dailyReviews.reviewDate, reviewDate))
      .limit(1);
    return row ? toDailyReview(row) : null;
  }

  // Owner scope: the user's own row wins, a system row is only the fallback.
  // Two plain lookups read more clearly than an OR with a priority ordering.
  const [owned] = await db
    .select()
    .from(dailyReviews)
    .where(and(eq(dailyReviews.reviewDate, reviewDate), eq(dailyReviews.authorId, options.userId)))
    .limit(1);
  if (owned) return toDailyReview(owned);

  const [system] = await db
    .select()
    .from(dailyReviews)
    .where(and(eq(dailyReviews.reviewDate, reviewDate), isNull(dailyReviews.authorId)))
    .limit(1);
  return system ? toDailyReview(system) : null;
}

/**
 * Lists reviews newest first (by trading day), with pagination and owner scope.
 *
 * Without a scope this is the legacy/admin listing of every row, unchanged. With
 * `options.userId` the result is the user's own reviews merged with the
 * ownerless system reviews, one entry per trading day: the user's row shadows
 * the system row of the same date. The merge happens in the repository (rather
 * than an `OR` plus a priority window query) because it is easier to reason
 * about. Fetching `limit + offset` rows per side is enough to build the page:
 * the first `limit + offset` rows of the merged order can only come from the
 * first `limit + offset` rows of each side, so whole tables are never loaded.
 */
export async function listDailyReviews(
  db: Db,
  options: ListDailyReviewsOptions = {},
): Promise<DailyReview[]> {
  const limit = options.limit ?? 30;
  const offset = options.offset ?? 0;

  if (options.userId == null) {
    // Legacy/admin listing, deliberately unchanged: every owner's row.
    const rows = await db
      .select()
      .from(dailyReviews)
      .orderBy(desc(dailyReviews.reviewDate))
      .limit(limit)
      .offset(offset);
    return rows.map(toDailyReview);
  }

  const window = limit + offset;
  const ownedRows = await db
    .select()
    .from(dailyReviews)
    .where(eq(dailyReviews.authorId, options.userId))
    .orderBy(desc(dailyReviews.reviewDate))
    .limit(window);
  const systemRows = await db
    .select()
    .from(dailyReviews)
    .where(isNull(dailyReviews.authorId))
    .orderBy(desc(dailyReviews.reviewDate))
    .limit(window);

  // A user's row shadows the system row for the same date: seeding the map with
  // the system rows first and overwriting with the user's keeps one entry per
  // day, with the user's content.
  const byDate = new Map<string, DailyReviewRow>();
  for (const row of systemRows) byDate.set(row.reviewDate, row);
  for (const row of ownedRows) byDate.set(row.reviewDate, row);

  return [...byDate.values()]
    .sort((a, b) => (a.reviewDate < b.reviewDate ? 1 : a.reviewDate > b.reviewDate ? -1 : 0))
    .slice(offset, offset + limit)
    .map(toDailyReview);
}
