import { z } from "zod";

/**
 * Daily pre-market / post-market contracts.
 *
 * The daily rhythm is the smallest unit of the research process: a plan is
 * written *before* the session, a review is written *after* it, and the pair is
 * kept as structured data rather than a free-text diary. Structure is what
 * makes a review retrievable later ("what did I expect, what actually happened,
 * why did it deviate, what constraint does tomorrow inherit?") and what lets the
 * memory loop cite evidence instead of anecdotes.
 *
 * `plan` is the pre-market checklist: breadth, index levels, watchlist triggers
 * and known risks. `review` is deliberately the same four fields the web form
 * (`apps/web/src/lib/daily.ts`) collects, so the localStorage draft and the
 * persisted record never mean different things.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });
const IsoDateSchema = z.iso.date();

/* -------------------------------------------------------------------------- */
/* Pre-market plan                                                             */
/* -------------------------------------------------------------------------- */

/** Kinds of pre-market items; kept open-ended by string values, not a DB enum. */
export const DailyPlanKindSchema = z.enum([
  "index",
  "breadth",
  "mover",
  "watchlist",
  "risk",
  "note",
]);
export type DailyPlanKind = z.infer<typeof DailyPlanKindSchema>;

/**
 * One actionable pre-market item.
 *
 * `level` is the numeric trigger the item is about (an index level, a breakout
 * price, an advance/decline count). It is nullable because not every item has
 * one; when present it is what tomorrow's hit/miss judgement can be checked
 * against mechanically.
 */
export const DailyPlanItemSchema = z.object({
  kind: DailyPlanKindSchema,
  /** Short label shown in the checklist, e.g. "SSE Composite above 3,250". */
  label: z.string().min(1).max(200),
  /** Longer context, the "why this matters" note. */
  detail: z.string().max(2_000).default(""),
  /** Instrument or index the item refers to, when it is about one specific thing. */
  symbol: z.string().min(1).nullable().default(null),
  /** Numeric trigger level for the item, when it has one. */
  level: z.number().nullable().default(null),
});
export type DailyPlanItem = z.infer<typeof DailyPlanItemSchema>;

/* -------------------------------------------------------------------------- */
/* Post-market review                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The four post-market fields.
 *
 * They are stored separately rather than as one blob because "why did it
 * deviate" is the one that feeds the next day's constraints, and "hit" versus
 * "miss" is the honest scoreboard. Blank is a valid value: an unwritten review
 * is stored as empty strings, not nulls.
 */
export const DailyReviewFieldsSchema = z.object({
  /** What played out as planned. */
  hits: z.string().default(""),
  /** What did not play out as planned. */
  misses: z.string().default(""),
  /** Why the actual path deviated from the plan. */
  deviation: z.string().default(""),
  /** Constraints the next session inherits (position caps, no-trade rules, …). */
  constraints: z.string().default(""),
});
export type DailyReviewFields = z.infer<typeof DailyReviewFieldsSchema>;

/* -------------------------------------------------------------------------- */
/* Persisted review                                                            */
/* -------------------------------------------------------------------------- */

/**
 * A persisted daily review. There is exactly one row per owner per `reviewDate`
 * (and `authorId: null` counts as one owner), so the market is the only other
 * dimension: an owner's date-wide record keyed by market.
 */
export const DailyReviewSchema = z.object({
  id: z.uuid(),
  /** Trading day the review belongs to (YYYY-MM-DD); unique per owner. */
  reviewDate: IsoDateSchema,
  /** Market id the review is scoped to, e.g. "cn". */
  market: z.string().min(1).max(32),
  plan: z.array(DailyPlanItemSchema),
  review: DailyReviewFieldsSchema,
  /**
   * Owner of the review, i.e. the user the row belongs to.
   *
   * The column keeps its historical `author_id` name (and this field its
   * `authorId` name), but its role is ownership: an owner-filtered read returns
   * the owner's rows plus the ownerless "system" rows, with the owner's row
   * shadowing the system row for the same day. Null means "no owner" (a review
   * written before ownership existed, or by an anonymous demo writer): it is
   * shared reference data, never another user's private notes.
   */
  authorId: z.string().min(1).nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type DailyReview = z.infer<typeof DailyReviewSchema>;

/**
 * Input for `upsertDailyReview`. `(reviewDate, authorId)` is the conflict key:
 * re-submitting the same day for the same owner replaces the plan and review
 * content instead of appending a second row, which is what makes the save button
 * idempotent. Two owners can each keep their own review for the same day.
 */
export const UpsertDailyReviewInputSchema = z.object({
  reviewDate: IsoDateSchema,
  market: z.string().min(1).max(32).default("cn"),
  plan: z.array(DailyPlanItemSchema).default([]),
  review: DailyReviewFieldsSchema.default({
    hits: "",
    misses: "",
    deviation: "",
    constraints: "",
  }),
  /**
   * Owner recorded on the row (the historical `author_id` column).
   *
   * Optional for compatibility: an anonymous demo write stores null. The API
   * layer should always set it from the signed-in user once auth is enabled.
   */
  authorId: z.string().min(1).nullable().default(null),
});
export type UpsertDailyReviewInput = z.input<typeof UpsertDailyReviewInputSchema>;
/** Parsed input: defaults materialised, safe to write. */
export type UpsertDailyReview = z.output<typeof UpsertDailyReviewInputSchema>;
