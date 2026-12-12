/**
 * Footprint and coverage of the edge cache.
 *
 * Everything here is a cheap SQLite counter: page bookkeeping for size, plus
 * `count`/`min`/`max` over the candles PK. It is what the desktop shell shows
 * in "local data" settings and what `pruneHotWindow` uses to decide whether a
 * capacity eviction is needed.
 */

import type { DatabaseSync } from "node:sqlite";

import { assertLocalSchema } from "./open.ts";

export interface DbStats {
  /**
   * Physical size estimate: `page_count × page_size`, i.e. the main database
   * file's logical size *including* reusable freelist pages. The WAL file may
   * hold additional uncheckpointed frames; call `PRAGMA wal_checkpoint` (or
   * `closeLocalDb`) before quoting a number to users.
   */
  bytes: number;
  /** Live size estimate: `(page_count − freelist_count) × page_size`. */
  usedBytes: number;
  /** Reusable freelist space: bytes that a future write can take back without growing the file. */
  freeBytes: number;
  pageSize: number;
  pages: number;
  /** Bar rows in `candles` (all intervals). */
  rows: number;
  /** Distinct instruments with at least one bar. */
  symbols: number;
  /** Oldest/newest `candles.ts` in epoch milliseconds, `null` when empty. */
  oldestTs: number | null;
  newestTs: number | null;
  /** Rows in `local_packs` — installed pack files, not bars. */
  packs: number;
  /** Sum of `local_packs.bytes`: the download size of every installed pack. */
  packBytes: number;
}

function readPragmaNumber(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number | bigint> | undefined;
  const first = row === undefined ? undefined : Object.values(row)[0];
  return Number(first ?? 0);
}

/** Snapshot of the edge cache: size, row count, symbol count and time coverage. */
export function dbStats(db: DatabaseSync): DbStats {
  assertLocalSchema(db);

  const pages = readPragmaNumber(db, "page_count");
  const pageSize = readPragmaNumber(db, "page_size");
  const freelist = readPragmaNumber(db, "freelist_count");
  const bytes = pages * pageSize;
  const freeBytes = freelist * pageSize;

  const rows = Number(
    (db.prepare("SELECT count(*) AS n FROM candles").get() as { n?: number } | undefined)?.n ?? 0,
  );
  const symbols = Number(
    (
      db.prepare("SELECT count(*) AS n FROM (SELECT DISTINCT instrument_id FROM candles)").get() as
        | { n?: number }
        | undefined
    )?.n ?? 0,
  );
  const range = db.prepare("SELECT min(ts) AS oldest, max(ts) AS newest FROM candles").get() as
    | { oldest?: number | null; newest?: number | null }
    | undefined;

  const packs = db
    .prepare("SELECT count(*) AS n, coalesce(sum(bytes), 0) AS bytes FROM local_packs")
    .get() as { n?: number; bytes?: number | bigint } | undefined;

  return {
    bytes,
    usedBytes: Math.max(0, bytes - freeBytes),
    freeBytes,
    pageSize,
    pages,
    rows,
    symbols,
    oldestTs: range?.oldest ?? null,
    newestTs: range?.newest ?? null,
    packs: Number(packs?.n ?? 0),
    packBytes: Number(packs?.bytes ?? 0),
  };
}
