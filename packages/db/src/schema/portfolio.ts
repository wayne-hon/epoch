import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Portfolio snapshots: the book the `portfolioManager` role is allowed to reason
 * about.
 *
 * A snapshot is a statement of *what the portfolio looked like at one close*:
 * net asset value, the cash sleeve and the positions it held (symbol, target
 * weight and, when known, shares and market value). It is deliberately an
 * observation rather than a formula: the numbers are what an operator (or,
 * later, the paper book) actually recorded on the day, so a research decision
 * can never silently change when history is re-derived.
 *
 * `(asOf, name)` is unique: one snapshot per book per trading day. Re-posting a
 * day replaces that row (a corrected close or an amended position) instead of
 * appending a second, subtly different truth; `createdAt` keeps recording when
 * that day first arrived.
 *
 * SQLite mapping follows `docs/design/database.md`: `jsonb` becomes
 * `text({ mode: "json" })` (drizzle parses on read / stringifies on write),
 * `timestamptz` becomes epoch milliseconds, and `asOf` is a canonical
 * `YYYY-MM-DD` trading day stored as text so lexicographic ordering is also
 * chronological ordering.
 */

/** One position inside a snapshot. Weights are fractions of NAV (0.05 = 5%). */
export interface PortfolioPosition {
  symbol: string;
  /** Target share of NAV, 0..1. The snapshot's weights sum to about 1 (plus cash). */
  weight: number;
  /** Number of shares held, when the writer knows it. */
  shares?: number;
  /** Mark-to-market value of the position at the snapshot close, when known. */
  marketValue?: number;
}

export const portfolioSnapshots = sqliteTable(
  "portfolio_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Trading day the snapshot describes, `YYYY-MM-DD` (UTC). */
    asOf: text("as_of").notNull(),
    /**
     * Book name, e.g. "main" or "600519 paper book". Part of the natural key:
     * several books can record the same day independently.
     */
    name: text("name").notNull(),
    /** Total net asset value (cash + positions value), in account currency. */
    nav: real("nav").notNull(),
    /** Cash sleeve at the close; 0 when the writer only knows invested weights. */
    cash: real("cash").notNull().default(0),
    /** Positions as JSON: `[{ symbol, weight, shares?, marketValue? }]`. */
    positions: text("positions", { mode: "json" }).$type<PortfolioPosition[]>().notNull(),
    /** Free-form provenance note (who/what produced the snapshot, and why). */
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    /** One snapshot per book per trading day: the upsert conflict target. */
    uniqueIndex("portfolio_snapshots_as_of_name_uq").on(table.asOf, table.name),
    /** "What did the book look like on this day?" and newest-first scans. */
    index("portfolio_snapshots_as_of_idx").on(table.asOf),
    index("portfolio_snapshots_created_idx").on(table.createdAt),
    check("portfolio_snapshots_nav_check", sql`"nav" >= 0`),
    check("portfolio_snapshots_cash_check", sql`"cash" >= 0`),
  ],
);

export type PortfolioSnapshotRow = typeof portfolioSnapshots.$inferSelect;
export type NewPortfolioSnapshotRow = typeof portfolioSnapshots.$inferInsert;
