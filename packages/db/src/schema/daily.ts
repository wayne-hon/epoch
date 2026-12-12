import { randomUUID } from "node:crypto";
import type { DailyPlanItem, DailyReviewFields } from "@epoch/core";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

/**
 * Daily pre-market / post-market persistence.
 *
 * One row per owner per trading day: `(review_date, author_id)` is unique, so
 * saving a review is an idempotent upsert rather than an append, and two users
 * reviewing the same day no longer overwrite each other.
 *
 * SQLite treats NULLs as distinct in a unique index (like every other SQL
 * engine), so the unique index alone cannot make ownerless rows unique per day.
 * The repository therefore resolves the ownerless "system" row explicitly
 * inside an immediate transaction (`SELECT … THEN UPDATE/INSERT`), which keeps
 * the anonymous upsert idempotent without an expression index. Owner rows keep
 * the plain composite unique index.
 *
 * `plan_json` and `review_json` reuse the `@epoch/core` contracts
 * (`DailyPlanItem[]`, `DailyReviewFields`) through `text({ mode: "json" })`, so
 * the stored document and the client contract cannot drift apart silently.
 */
export const dailyReviews = sqliteTable(
  "daily_reviews",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Trading day (YYYY-MM-DD); part of the upsert conflict key. */
    reviewDate: text("review_date").notNull(),
    /** Market the review is scoped to, e.g. "cn". */
    market: text("market").notNull(),
    /** Pre-market plan items, written before the session. */
    planJson: text("plan_json", { mode: "json" }).$type<DailyPlanItem[]>().notNull(),
    /** Post-market hit/miss/deviation/constraints fields, written after it. */
    reviewJson: text("review_json", { mode: "json" }).$type<DailyReviewFields>().notNull(),
    /**
     * Owner of the review, stored under the historical `author_id` column name.
     *
     * Its role is ownership, not authorship metadata: owner-filtered reads match
     * on it, and null means "no owner" (a pre-ownership or anonymous demo row),
     * which an owner-filtered read never returns. `cascade` matches the research
     * ledger: deleting an account removes the reviews it owns.
     */
    authorId: text("author_id").references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    /**
     * One review per owner per day. Null owners are handled by the repository
     * (see the module comment); this index is the conflict target for owner
     * rows and the backstop against duplicate owner rows.
     */
    uniqueIndex("daily_reviews_date_author_uq").on(table.reviewDate, table.authorId),
    /** Owner-scoped reads (`WHERE author_id = …`). */
    index("daily_reviews_author_idx").on(table.authorId),
  ],
);

export type DailyReviewRow = typeof dailyReviews.$inferSelect;
export type NewDailyReviewRow = typeof dailyReviews.$inferInsert;
