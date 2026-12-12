import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

/**
 * Paper-trading evidence for GATE 02.
 *
 * The paper book is a small ledger rather than a derived view: an account row
 * says *which* strategy is being tracked and with what starting capital, and one
 * net-asset-value row per trading day is the time series the gate is evaluated
 * on. Nothing here is computed from market data at read time — the numbers are
 * what an operator (or the execution module) actually observed at the close, so
 * the evidence cannot silently change when history is re-ingested.
 *
 * SQLite mapping follows `docs/design/database.md`: timestamps are UTC epoch
 * milliseconds, money-sized floats are `real` and every value that must be
 * orderable is stored as canonical text (`YYYY-MM-DD` dates sort
 * lexicographically, so `ORDER BY date` is also chronological).
 */

export const paperAccounts = sqliteTable(
  "paper_accounts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /**
     * Strategy the account tracks. Deliberately not a foreign key: the strategy
     * lifecycle (`strategy_state`) keys on a caller-minted id and a paper account
     * may legitimately be opened before the strategy is registered, exactly like
     * `strategy_graveyard`.
     */
    strategyId: text("strategy_id").notNull(),
    /** Human label, e.g. "600519.SH sma20/60 paper book". */
    name: text("name").notNull(),
    /** Starting equity of the simulated book, in account currency. */
    initialCapital: real("initial_capital").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("paper_accounts_strategy_idx").on(table.strategyId),
    index("paper_accounts_created_idx").on(table.createdAt),
    check("paper_accounts_initial_capital_check", sql`"initial_capital" > 0`),
  ],
);

export const paperNav = sqliteTable(
  "paper_nav",
  {
    /** Account the observation belongs to (`paper_accounts.id`). */
    accountId: text("account_id")
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    /**
     * Trading day the observation describes (`YYYY-MM-DD`).
     *
     * Part of the primary key: a day is written once and re-submitting it
     * overwrites the snapshot, so the series is one row per account per day and
     * an accidental retry cannot double-count equity.
     */
    date: text("date").notNull(),
    /** Total net asset value (cash + positions), in account currency. */
    nav: real("nav").notNull(),
    /** Cash sleeve of the book at the close. */
    cash: real("cash").notNull(),
    /** Mark-to-market value of open positions at the close. */
    positionsValue: real("positions_value").notNull(),
    /**
     * Cumulative P&L of the account as a decimal of `initialCapital` (0.05 = +5%).
     * Stored rather than derived because the account's starting capital is the
     * only baseline the operator could have known on the day.
     */
    pnlPct: real("pnl_pct").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.date] }),
    /** Cross-account day queries and the "latest N days" reads. */
    index("paper_nav_date_idx").on(table.date),
    check("paper_nav_nav_check", sql`"nav" >= 0`),
    check("paper_nav_cash_check", sql`"cash" >= 0`),
    check("paper_nav_positions_value_check", sql`"positions_value" >= 0`),
  ],
);

export type PaperAccountRow = typeof paperAccounts.$inferSelect;
export type NewPaperAccountRow = typeof paperAccounts.$inferInsert;
export type PaperNavRow = typeof paperNav.$inferSelect;
export type NewPaperNavRow = typeof paperNav.$inferInsert;
