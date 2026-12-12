/**
 * Hot-window pruning for the edge cache.
 *
 * The edge deliberately holds only a *hot window* of bars (docs/design/embedded-db.md):
 * recent history plus whatever the user is looking at. Cold history lives in
 * `.epochpack` files and is re-read on demand, so the local SQLite file must not
 * grow without bound on a 64 GB phone.
 *
 * Two independent rules, applied in this order:
 *
 * 1. **Age** — delete every bar older than `now - maxAgeDays` (all intervals).
 * 2. **Capacity** — while the live size estimate exceeds `maxBytes`, evict
 *    *whole symbols* rather than partial series. A symbol is chosen by its
 *    newest bar, oldest first: the stalest window goes first, and a symbol that
 *    survives always keeps its entire history, so a range query never returns a
 *    silently truncated series. The freshest symbol is never evicted; if it
 *    alone exceeds the budget the result reports `overBudget` instead of
 *    deleting it (and/or destroying the last thing the user can look at).
 *
 * Deletes free SQLite pages into the freelist; the file itself only shrinks on
 * `VACUUM`. The result reports both the row counts and the freed page estimate
 * so a caller can decide whether a maintenance `VACUUM` is worth its IO.
 */

import type { DatabaseSync } from "node:sqlite";

import { LocalDbError } from "./errors.ts";
import { assertLocalSchema } from "./open.ts";

const MS_PER_DAY = 86_400_000;

/** Candidate eviction order: whole symbols, stalest window first. */
const SYMBOL_WINDOW_SQL = `
  SELECT c.instrument_id AS instrument_id, i.symbol AS symbol, max(c.ts) AS newest, count(*) AS rows
  FROM candles c
  JOIN instruments i ON i.id = c.instrument_id
  GROUP BY c.instrument_id
  ORDER BY newest ASC, i.symbol ASC`;

export interface PruneHotWindowOptions {
  /** Drop bars with `ts < now - maxAgeDays × 86_400_000`. */
  maxAgeDays?: number;
  /** Live-size budget: evict whole symbols until `usedBytes <= maxBytes`. */
  maxBytes?: number;
  /** Clock used for the age cutoff; injectable so tests are deterministic. */
  now?: Date | number;
}

export interface PruneHotWindowResult {
  /** Epoch ms the prune ran at. */
  prunedAt: number;
  /** Age boundary (`ts < cutoffTs` was deleted), `null` when age pruning was off. */
  cutoffTs: number | null;
  /** Bars removed by the age rule. */
  expiredRows: number;
  /** Bars removed by whole-symbol capacity eviction. */
  evictedRows: number;
  /** `expiredRows + evictedRows`. */
  deletedRows: number;
  /** Symbols removed by capacity eviction, stalest first. */
  evictedSymbols: string[];
  /** Installed-pack records dropped because pruning invalidated their coverage. */
  droppedPacks: string[];
  /** Increase in `PRAGMA freelist_count` — pages the next writes can reuse. */
  freedPages: number;
  /** `freedPages × pageSize`, the estimate of reusable space. */
  freedBytes: number;
  /** `page_count × page_size` before the prune. */
  beforeBytes: number;
  /** `page_count × page_size` after the prune. */
  afterBytes: number;
  /** Live-size estimate (`pages − freelist`) before the prune. */
  beforeUsedBytes: number;
  /** Live-size estimate (`pages − freelist`) after the prune. */
  afterUsedBytes: number;
  /** `true` when one symbol alone still exceeds `maxBytes`; nothing more was evicted. */
  overBudget: boolean;
  maxBytes: number | null;
  maxAgeDays: number | null;
}

interface Footprint {
  pages: number;
  pageSize: number;
  freelistPages: number;
}

interface SymbolWindow {
  instrument_id: string;
  symbol: string;
  newest: number;
  rows: number;
}

function readPragmaNumber(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number | bigint> | undefined;
  const first = row === undefined ? undefined : Object.values(row)[0];
  return Number(first ?? 0);
}

function footprint(db: DatabaseSync): Footprint {
  return {
    pages: readPragmaNumber(db, "page_count"),
    pageSize: readPragmaNumber(db, "page_size"),
    freelistPages: readPragmaNumber(db, "freelist_count"),
  };
}

function liveBytes(db: DatabaseSync): number {
  const current = footprint(db);
  return Math.max(0, current.pages - current.freelistPages) * current.pageSize;
}

function toEpochMs(value: Date | number | undefined): number {
  if (value === undefined) return Date.now();
  const ms = value instanceof Date ? value.getTime() : value;
  if (!Number.isFinite(ms)) {
    throw new LocalDbError("ERR_LOCAL_INPUT", `now must be a valid date, got ${String(value)}`);
  }
  return Math.trunc(ms);
}

interface InstalledPackRow {
  pack_id: string;
  symbols: string;
  as_of: string | null;
}

/**
 * Drops `local_packs` rows whose coverage the prune just invalidated.
 *
 * `installPack` treats a recorded pack id as "already installed". If pruning
 * deleted some of those bars, keeping the record would make the next install
 * return `skipped` while the data is still missing. A pack is dropped when its
 * `as_of` predates the age cutoff or when any of its symbols was evicted.
 */
function expireInstalledPacks(
  db: DatabaseSync,
  cutoffTs: number | null,
  evictedSymbols: readonly string[],
): string[] {
  const cutoffIso = cutoffTs === null ? null : new Date(cutoffTs).toISOString();
  const rows = db.prepare("SELECT pack_id, symbols, as_of FROM local_packs").all() as unknown as
    | InstalledPackRow[]
    | undefined;
  if (!rows || rows.length === 0) return [];

  const evicted = new Set(evictedSymbols);
  const remove = db.prepare("DELETE FROM local_packs WHERE pack_id = ?");
  const dropped: string[] = [];
  for (const row of rows) {
    let symbols: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.symbols);
      if (Array.isArray(parsed))
        symbols = parsed.filter((item): item is string => typeof item === "string");
    } catch {
      symbols = [];
    }
    const touchesEvictedSymbol = symbols.some((symbol) => evicted.has(symbol));
    const olderThanCutoff = cutoffIso !== null && row.as_of !== null && row.as_of < cutoffIso;
    if (touchesEvictedSymbol || olderThanCutoff) {
      remove.run(row.pack_id);
      dropped.push(row.pack_id);
    }
  }
  return dropped;
}

function requireNonNegative(value: number | undefined, name: string): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new LocalDbError(
      "ERR_LOCAL_INPUT",
      `${name} must be a finite non-negative number, got ${String(value)}`,
    );
  }
}

/**
 * Prunes the hot window and reports what it removed.
 *
 * @throws {LocalDbError} `ERR_LOCAL_INPUT` for negative/finite budgets,
 * `ERR_LOCAL_SCHEMA` when the handle was never initialised.
 */
export function pruneHotWindow(
  db: DatabaseSync,
  options: PruneHotWindowOptions = {},
): PruneHotWindowResult {
  assertLocalSchema(db);
  requireNonNegative(options.maxAgeDays, "maxAgeDays");
  requireNonNegative(options.maxBytes, "maxBytes");

  const nowMs = toEpochMs(options.now);
  const maxAgeDays = options.maxAgeDays ?? null;
  const maxBytes = options.maxBytes ?? null;
  const before = footprint(db);

  let expiredRows = 0;
  let evictedRows = 0;
  let overBudget = false;
  let cutoffTs: number | null = null;
  const evictedSymbols: string[] = [];

  if (maxAgeDays !== null || maxBytes !== null) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (maxAgeDays !== null) {
        cutoffTs = Math.trunc(nowMs - maxAgeDays * MS_PER_DAY);
        const result = db.prepare("DELETE FROM candles WHERE ts < ?").run(cutoffTs);
        expiredRows = Number(result.changes);
      }

      if (maxBytes !== null) {
        const candidates = db.prepare(SYMBOL_WINDOW_SQL);
        const evictSymbol = db.prepare("DELETE FROM candles WHERE instrument_id = ?");
        // Bounded by the number of symbols with bars; the guard is belt-and-braces
        // so a pathological SQLite accounting bug can never spin here forever.
        for (let guard = 0; guard < 100_000; guard += 1) {
          if (liveBytes(db) <= maxBytes) break;
          const rows = candidates.all() as unknown as SymbolWindow[];
          if (rows.length <= 1) {
            // Keep the freshest symbol even when it alone is over budget.
            overBudget = true;
            break;
          }
          const victim = rows[0] as SymbolWindow;
          const deleted = evictSymbol.run(victim.instrument_id);
          evictedRows += Number(deleted.changes);
          evictedSymbols.push(victim.symbol);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite may already have aborted the transaction; report the original error.
      }
      throw error;
    }
  }

  // Pruning invalidates part of what the installed packs claim to cover. Drop
  // those pack records inside the same logical operation so a later re-install
  // is not skipped as "already installed" while the rows are gone.
  const droppedPacks = expireInstalledPacks(db, cutoffTs, evictedSymbols);

  const after = footprint(db);
  const freedPages = Math.max(0, after.freelistPages - before.freelistPages);
  return {
    prunedAt: nowMs,
    cutoffTs,
    expiredRows,
    evictedRows,
    deletedRows: expiredRows + evictedRows,
    evictedSymbols,
    droppedPacks,
    freedPages,
    freedBytes: freedPages * after.pageSize,
    beforeBytes: before.pages * before.pageSize,
    afterBytes: after.pages * after.pageSize,
    beforeUsedBytes: Math.max(0, before.pages - before.freelistPages) * before.pageSize,
    afterUsedBytes: Math.max(0, after.pages - after.freelistPages) * after.pageSize,
    overBudget,
    maxBytes,
    maxAgeDays,
  };
}
