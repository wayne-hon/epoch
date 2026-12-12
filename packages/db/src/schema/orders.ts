import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { paperAccounts } from "./paper";

/**
 * Paper fills — the execution evidence behind GATE 02/03.
 *
 * A fill is a completed trade in the simulated book: the gate needs to know that
 * the strategy actually traded (not just that equity moved), and how much
 * notional/fee it paid to do so. `notional` and `fee` are persisted rather than
 * derived from `qty × price` at read time so the recorded cost is immutable
 * evidence, even if the price is later re-stated.
 *
 * Orders themselves (pending/cancelled intent) are not modelled yet: paper
 * trading currently records executions only, which is what the gate consumes.
 * The file is named `orders` because that is the domain this table will grow
 * into when broker simulation arrives (see `docs/subsystems/paper-gate.md`).
 */

export const PAPER_FILL_SIDES = ["buy", "sell"] as const;
export type PaperFillSide = (typeof PAPER_FILL_SIDES)[number];

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`"${column}" in (${values.map((value) => `'${value}'`).join(", ")})`);

export const paperFills = sqliteTable(
  "paper_fills",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    /** Trading day the fill belongs to (`YYYY-MM-DD`); also the gate's bucket. */
    date: text("date").notNull(),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: PAPER_FILL_SIDES }).notNull(),
    /** Executed quantity; fractional units are valid for non-lot markets. */
    qty: real("qty").notNull(),
    /** Average fill price. */
    price: real("price").notNull(),
    /** Executed notional (qty × price), in account currency. */
    notional: real("notional").notNull(),
    /** Commission + slippage charged on the fill. */
    fee: real("fee").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    /** "all fills of an account, a day at a time" — the gate's access path. */
    index("paper_fills_account_date_idx").on(table.accountId, table.date),
    index("paper_fills_symbol_idx").on(table.symbol),
    index("paper_fills_created_idx").on(table.createdAt),
    check("paper_fills_side_check", inList("side", PAPER_FILL_SIDES)),
    check("paper_fills_qty_check", sql`"qty" > 0`),
    check("paper_fills_price_check", sql`"price" > 0`),
    check("paper_fills_notional_check", sql`"notional" > 0`),
    check("paper_fills_fee_check", sql`"fee" >= 0`),
  ],
);

export type PaperFillRow = typeof paperFills.$inferSelect;
export type NewPaperFillRow = typeof paperFills.$inferInsert;
