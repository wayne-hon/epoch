import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { dataSnapshots } from "../schema/snapshot";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";
import { countDailyBarsUpTo, resolveUniverse } from "./candles";
import { normalizeDataAsOf } from "./registry";

/**
 * Point-in-time snapshot persistence.
 *
 * A snapshot freezes the *coverage* side of point-in-time data for one trading
 * day: which instruments the store held, a content hash of that universe, and
 * how many daily bars it held for them up to and including that day. Together
 * with `candles.ingestedAt` it lets validation answer two separate questions:
 *
 * - `ingestedAt` — could a reader at the cut-off have seen this row?
 * - snapshot     — what universe was frozen as of the cut-off, and how much
 *                  history backed it?
 *
 * `(asOf, universeHash)` is unique, so registering the same universe twice for
 * the same day is idempotent: the original row comes back with
 * `created: false`. That mirrors the reproducibility registry's content-address
 * rule and keeps a re-run from minting a second "discovery".
 */

/** A frozen universe record, as repositories return it (ISO timestamps). */
export interface DataSnapshot {
  id: string;
  /** Trading day covered, `YYYY-MM-DD` (UTC). */
  asOf: string;
  /** Lowercase hex sha256 of the sorted symbol list. */
  universeHash: string;
  symbolsCount: number;
  /** Daily bars at or before `asOf` for the frozen universe. */
  barCount: number;
  /** The sorted, de-duplicated instrument symbols the snapshot covers. */
  symbols: string[];
  note: string | null;
  /** ISO-8601 creation instant. */
  createdAt: string;
}

export interface CreateSnapshotInput {
  /** Trading day the snapshot is valid for, `YYYY-MM-DD` (or any string starting with one). */
  asOf: string;
  /** Universe to freeze; symbols are trimmed, upper-cased, de-duplicated and sorted. */
  symbols: readonly string[];
  /** Free-form provenance note (who/what produced it). */
  note?: string | null;
}

export interface CreateSnapshotResult {
  snapshot: DataSnapshot;
  /** True when this call inserted the row, false when it deduplicated. */
  created: boolean;
}

export interface ListSnapshotsOptions {
  /** Filter to one trading day (`YYYY-MM-DD`); omitted means every day. */
  asOf?: string;
  /** Maximum number of rows, newest first; defaults to 50. */
  limit?: number;
}

/**
 * Canonical symbol list: trimmed, upper-cased, de-duplicated, sorted.
 *
 * Sorting is what makes the hash stable: two callers that happen to pass the
 * same universe in a different order must produce the same `(asOf,
 * universeHash)` content address.
 */
export function normalizeUniverse(symbols: readonly string[]): string[] {
  return [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()))]
    .filter((symbol) => symbol.length > 0)
    .sort();
}

/**
 * SHA-256 (lowercase hex) of the sorted symbol list, one symbol per line.
 *
 * Newline joining is deliberate: symbols cannot contain newlines, so the
 * serialisation is unambiguous (no JSON escaping rules to agree on between
 * callers, languages or future reimplementations).
 */
export function hashUniverse(symbols: readonly string[]): string {
  return createHash("sha256").update(normalizeUniverse(symbols).join("\n")).digest("hex");
}

function toSnapshot(row: typeof dataSnapshots.$inferSelect): DataSnapshot {
  return {
    id: row.id,
    asOf: row.asOf,
    universeHash: row.universeHash,
    symbolsCount: row.symbolsCount,
    barCount: row.barCount,
    symbols: row.symbols,
    note: row.note,
    createdAt: toIsoString(row.createdAt),
  };
}

/**
 * Registers a snapshot, idempotently.
 *
 * The read-then-insert runs inside `BEGIN IMMEDIATE` (SQLite's write lock for
 * the whole check), so two concurrent registrations of the same content address
 * cannot both insert; the unique index on `(as_of, universe_hash)` is the
 * backstop if a writer bypasses the transaction.
 */
export async function createSnapshot(
  db: Db,
  input: CreateSnapshotInput,
): Promise<CreateSnapshotResult> {
  const asOf = normalizeDataAsOf(input.asOf);
  const symbols = normalizeUniverse(input.symbols);
  if (symbols.length === 0) throw new Error("A snapshot needs at least one symbol");
  const universeHash = hashUniverse(symbols);

  return db.transaction(
    async (tx) => {
      const scoped = tx as unknown as Db;
      const [existing] = await scoped
        .select()
        .from(dataSnapshots)
        .where(and(eq(dataSnapshots.asOf, asOf), eq(dataSnapshots.universeHash, universeHash)))
        .limit(1);
      if (existing) return { snapshot: toSnapshot(existing), created: false };

      // Coverage evidence: how much daily history the frozen universe actually
      // had on that day. Computed once, at creation, so the claim is auditable.
      const { entries, unknown } = await resolveUniverse(scoped, symbols);
      if (unknown.length > 0) {
        throw new Error(`Unknown instruments for snapshot: ${unknown.join(", ")}`);
      }
      const barCount = await countDailyBarsUpTo(
        scoped,
        entries.map((entry) => entry.id),
        asOf,
      );

      const [row] = await scoped
        .insert(dataSnapshots)
        .values({
          asOf,
          universeHash,
          symbolsCount: symbols.length,
          barCount,
          symbols,
          note: input.note?.trim() ? input.note.trim() : null,
        })
        // Another writer may have won the race between the SELECT and INSERT;
        // the unique index turns that into a no-op instead of a 500.
        .onConflictDoNothing()
        .returning();
      if (row) return { snapshot: toSnapshot(row), created: true };

      const [raced] = await scoped
        .select()
        .from(dataSnapshots)
        .where(and(eq(dataSnapshots.asOf, asOf), eq(dataSnapshots.universeHash, universeHash)))
        .limit(1);
      if (!raced) throw new Error("Failed to register the data snapshot");
      return { snapshot: toSnapshot(raced), created: false };
    },
    { behavior: "immediate" },
  );
}

/**
 * Newest snapshot for a trading day, or null when the day was never frozen.
 *
 * A day can legitimately hold several snapshots (different universe hashes, for
 * example a tentative partial universe and the final one). Validation wants the
 * latest registered one, which is the most recent statement about that day;
 * pass `universeHash` to pin an exact universe instead.
 */
export async function getSnapshotByAsOf(
  db: Db,
  asOf: string,
  universeHash?: string,
): Promise<DataSnapshot | null> {
  const day = normalizeDataAsOf(asOf);
  const conditions = [eq(dataSnapshots.asOf, day)];
  if (universeHash) conditions.push(eq(dataSnapshots.universeHash, universeHash));
  const [row] = await db
    .select()
    .from(dataSnapshots)
    .where(and(...conditions))
    .orderBy(desc(dataSnapshots.createdAt), desc(dataSnapshots.id))
    .limit(1);
  return row ? toSnapshot(row) : null;
}

/** Lists snapshots newest first, optionally for one trading day. */
export async function listSnapshots(
  db: Db,
  options: ListSnapshotsOptions = {},
): Promise<DataSnapshot[]> {
  const limit = options.limit ?? 50;
  const rows = options.asOf
    ? await db
        .select()
        .from(dataSnapshots)
        .where(eq(dataSnapshots.asOf, normalizeDataAsOf(options.asOf)))
        .orderBy(desc(dataSnapshots.createdAt), desc(dataSnapshots.id))
        .limit(limit)
    : await db
        .select()
        .from(dataSnapshots)
        .orderBy(desc(dataSnapshots.createdAt), desc(dataSnapshots.id))
        .limit(limit);
  return rows.map(toSnapshot);
}
