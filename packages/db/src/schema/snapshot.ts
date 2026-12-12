import { randomUUID } from "node:crypto";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Point-in-time (PIT) data snapshots.
 *
 * A snapshot is a frozen record of *which instruments the store covered* at the
 * close of a trading day, plus a content hash of that universe. It is the
 * evidence side of the PIT problem: `candles.ingestedAt` proves *when* a row
 * arrived, and a snapshot proves *what the universe looked like* on a date.
 * Validation only calls data point-in-time when both hold (see
 * `apps/api/src/services/validation.ts`).
 *
 * `(asOf, universeHash)` is unique: re-registering the same universe for the
 * same day returns the original row (`created: false`) instead of minting a
 * second, subtly different "snapshot" of the same evidence.
 *
 * SQLite mapping follows the rest of the schema: `jsonb` becomes
 * `text({ mode: "json" })` (drizzle parses on read / stringifies on write) and
 * `timestamptz` becomes epoch milliseconds. `asOf` is a plain `YYYY-MM-DD`
 * trading day, not an instant, so it stays `text` and is never timezone-shifted.
 */
export const dataSnapshots = sqliteTable(
  "data_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Trading day the frozen universe is valid for, `YYYY-MM-DD` (UTC). */
    asOf: text("as_of").notNull(),
    /** Lowercase hex sha256 of the sorted symbol list (see `hashUniverse`). */
    universeHash: text("universe_hash").notNull(),
    /** Number of symbols in the frozen universe. */
    symbolsCount: integer("symbols_count").notNull(),
    /** Daily bars at or before `asOf` for those symbols (coverage evidence). */
    barCount: integer("bar_count").notNull(),
    /** The sorted instrument symbols the snapshot covers. */
    symbols: text("symbols", { mode: "json" }).$type<string[]>().notNull(),
    /** Free-form provenance note (who/what produced the snapshot, and why). */
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    /** Idempotency key: one row per (trading day, universe). */
    uniqueIndex("data_snapshots_as_of_hash_uq").on(table.asOf, table.universeHash),
    /** Point lookups: "what snapshot(s) exist for this as-of date?". */
    index("data_snapshots_as_of_idx").on(table.asOf),
    /** Newest-first listing. */
    index("data_snapshots_created_idx").on(table.createdAt),
  ],
);

export type DataSnapshotRow = typeof dataSnapshots.$inferSelect;
export type NewDataSnapshotRow = typeof dataSnapshots.$inferInsert;
