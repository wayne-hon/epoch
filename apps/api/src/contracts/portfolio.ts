import { DEFAULT_PORTFOLIO_NAME } from "@epoch/db";
import { z } from "zod";

/**
 * Wire contracts for portfolio snapshots.
 *
 * A snapshot is the book the `portfolioManager` role reasons about: one close's
 * NAV, cash sleeve and positions (symbol + target weight, plus shares/market
 * value when the writer knows them). It is written by an operator (or, later, by
 * the paper book) and read by the team wiring, so the same JSON shape serves both
 * the HTTP surface and the role input.
 *
 * Caliber: `weight` is a fraction of NAV (0.05 = 5%). Weights sum to about 1 for a
 * fully invested book; the remainder is the cash sleeve and `nav = cash +
 * positions' market value`. The repository does not force the sum, because a
 * leveraged or partially hedged book can legitimately differ — the team treats
 * the numbers as evidence, not as a constraint to be "fixed up".
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const PortfolioPositionSchema = z.object({
  /** Instrument symbol, e.g. "600519.SH". Normalized to upper case on write. */
  symbol: z.string().trim().min(1).max(32),
  /**
   * Target share of NAV, 0..1 (0.05 = 5%). Omitted when the writer could not
   * compute it — e.g. a snapshot derived from paper fills whose mark price is
   * missing. Unknown is never serialised as 0.
   */
  weight: z.number().min(0).max(1).optional(),
  /** Shares held, when the writer knows them. */
  shares: z.number().positive().optional(),
  /** Mark-to-market value at the close, when known. */
  marketValue: z.number().nonnegative().optional(),
});

/**
 * A hand-written snapshot must state a weight: unlike a derived book it has no
 * execution ledger to fall back on, so "no weight" would make it unusable to the
 * portfolioManager. Derived snapshots use {@link PortfolioPositionSchema}.
 */
export const PortfolioPositionBodySchema = PortfolioPositionSchema.extend({
  weight: z.number().min(0).max(1),
});

export const PortfolioSnapshotSchema = z.object({
  id: z.uuid(),
  /** Trading day the snapshot describes (`YYYY-MM-DD`). */
  asOf: z.iso.date(),
  /** Book name; `(asOf, name)` is unique. Defaults to "main". */
  name: z.string().min(1).max(200),
  /** Total net asset value (cash + positions value), in account currency. */
  nav: z.number().nonnegative(),
  /** Cash sleeve at the close. */
  cash: z.number().nonnegative(),
  positions: z.array(PortfolioPositionSchema),
  /** Provenance note, or null. */
  note: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});

/* -------------------------------------------------------------------------- */
/* Requests                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * One snapshot write. `asOf` defaults to today and `name` to the default book;
 * re-posting the same `(asOf, name)` replaces that day (`200` instead of `201`).
 * `positions` is required: a snapshot that does not say what the book holds is
 * not portfolio evidence.
 */
export const UpsertPortfolioSnapshotBodySchema = z.object({
  asOf: z.iso.date().optional(),
  name: z.string().trim().min(1).max(200).default(DEFAULT_PORTFOLIO_NAME),
  nav: z.number().nonnegative(),
  cash: z.number().nonnegative().optional(),
  positions: z.array(PortfolioPositionBodySchema).max(500),
  note: z.string().trim().max(2_000).optional(),
});

export const PortfolioSnapshotListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const LatestPortfolioSnapshotQuerySchema = z.object({
  /** Restrict to one book; omitted returns the newest snapshot of any book. */
  name: z.string().trim().min(1).max(200).optional(),
});

/* -------------------------------------------------------------------------- */
/* Responses                                                                   */
/* -------------------------------------------------------------------------- */

export const PortfolioSnapshotResponseSchema = z.object({ snapshot: PortfolioSnapshotSchema });

export const PortfolioSnapshotListResponseSchema = z.object({
  snapshots: z.array(PortfolioSnapshotSchema),
});
