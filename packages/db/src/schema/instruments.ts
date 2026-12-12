import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tradable instruments.
 *
 * SQLite mapping notes (see `docs/design/database.md`):
 * - `uuid`       -> `text` with an application-side `crypto.randomUUID()` default
 * - `enum`       -> `text` + `CHECK (col IN (…))`, TS side keeps the union
 * - `timestamptz`-> `integer({ mode: "timestamp_ms" })`
 * - `bigint`     -> `integer` (SQLite integers are 64-bit; values stay < 2^53)
 * - `numeric`    -> `real` for prices/percentages (documented, not mixed with ints)
 */

/** Allowed asset classes; mirrored by the CHECK constraint and the TS union. */
export const ASSET_CLASSES = ["equity", "etf", "fund", "futures", "index", "crypto", "fx"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

const assetClassCheck = sql`"asset_class" in ('equity', 'etf', 'fund', 'futures', 'index', 'crypto', 'fx')`;

export const instruments = sqliteTable(
  "instruments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    symbol: text("symbol").notNull().unique(),
    name: text("name").notNull(),
    market: text("market").notNull().default("us"),
    exchange: text("exchange").notNull(),
    board: text("board"),
    currency: text("currency").notNull(),
    assetClass: text("asset_class", { enum: ASSET_CLASSES }).notNull(),
    sector: text("sector"),
    country: text("country"),
    sharesOutstanding: integer("shares_outstanding"),
    lotSize: integer("lot_size").notNull().default(1),
    priceLimitPct: real("price_limit_pct"),
    description: text("description"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("instruments_asset_class_idx").on(table.assetClass),
    index("instruments_market_idx").on(table.market),
    index("instruments_sector_idx").on(table.sector),
    check("instruments_asset_class_check", assetClassCheck),
  ],
);

export type InstrumentRow = typeof instruments.$inferSelect;
export type NewInstrumentRow = typeof instruments.$inferInsert;
