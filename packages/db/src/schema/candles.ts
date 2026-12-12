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
import { instruments } from "./instruments";

/**
 * When a row was first written to this store, as opposed to when the market
 * printed it (`ts`).
 *
 * This is the second, arrival-side timestamp of the point-in-time model: a
 * bar's `ts` says what the row describes, `ingestedAt` says when the store
 * learned it. An as-of read keeps only rows whose `ts` **and** `ingestedAt` are
 * at or before the cut-off, so a bar that was back-filled after the fact can
 * never masquerade as data that was observable at the cut-off.
 *
 * It defaults to the insert instant at the database level (`defaultNow()`), so
 * every writer records an honest arrival time without having to know about the
 * column. The migration that introduced it stamped pre-existing rows with the
 * migration instant — see `docs/subsystems/pit-snapshot.md` for why such rows can
 * never prove point-in-time status.
 */

/** Bar intervals; mirrored by the CHECK constraint and the TS union. */
export const CANDLE_INTERVALS = ["1h", "1d", "1w", "1M"] as const;
export type CandleInterval = (typeof CANDLE_INTERVALS)[number];

const intervalCheck = sql`"interval" in ('1h', '1d', '1w', '1M')`;

/**
 * OHLCV bars. The composite primary key doubles as the ingestion idempotency
 * key: re-running an import can safely `ON CONFLICT DO NOTHING`.
 *
 * This is the hot table (hundreds of thousands of rows), so it is declared
 * `WITHOUT ROWID` — the baseline migration appends that clause to the generated
 * DDL and drizzle-kit does not model it, which is why `db:generate` shows no
 * drift for it. Clustering by `(instrument_id, interval, ts)` is exactly the
 * access pattern of the range queries.
 */
export const candles = sqliteTable(
  "candles",
  {
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "cascade" }),
    interval: text("interval", { enum: CANDLE_INTERVALS }).notNull(),
    ts: integer("ts", { mode: "timestamp_ms" }).notNull(),
    open: real("open").notNull(),
    high: real("high").notNull(),
    low: real("low").notNull(),
    close: real("close").notNull(),
    volume: real("volume").notNull().default(0),
    /** Arrival (write) instant; the point-in-time counterpart of `ts`. */
    ingestedAt: integer("ingested_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.instrumentId, table.interval, table.ts] }),
    index("candles_interval_ts_idx").on(table.interval, table.ts),
    check("candles_interval_check", intervalCheck),
  ],
);

export type CandleRow = typeof candles.$inferSelect;
export type NewCandleRow = typeof candles.$inferInsert;
