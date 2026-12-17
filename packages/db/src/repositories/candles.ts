import type { Candle, Interval } from "@epoch/core";
import { and, asc, desc, eq, gt, gte, inArray, lte, sql } from "drizzle-orm";
import { candles, type NewCandleRow } from "../schema/candles";
import { instruments } from "../schema/instruments";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/** Milliseconds in a UTC day; as-of windows are day-granular by contract. */
const DAY_MS = 86_400_000;

export async function insertCandles(
  db: Db,
  rows: NewCandleRow[],
  chunkSize = 1_000,
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    if (chunk.length === 0) continue;
    await db.insert(candles).values(chunk).onConflictDoNothing();
  }
}

/**
 * End of the UTC day named by an ISO date, inclusive: `23:59:59.999Z`.
 *
 * The point-in-time cut-off is a *day*, not an instant, because daily bars are
 * stamped at UTC midnight and "as of 2026-12-03" means "everything the store
 * could have observed by the close of that day". Both sides of the PIT
 * comparison — `ts` (what the bar describes) and `ingested_at` (when the store
 * learned it) — use this same boundary.
 *
 * Throws on anything that is not a real `YYYY-MM-DD` date; callers validate the
 * request first, so this is a programming-error guard rather than user input
 * parsing.
 */
export function resolveAsOfBoundary(asOf: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOf.trim());
  if (!match) throw new Error(`Invalid asOf "${asOf}" (expected YYYY-MM-DD)`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const start = Date.UTC(year, month - 1, day);
  if (new Date(start).toISOString().slice(0, 10) !== asOf.trim()) {
    throw new Error(`Invalid asOf "${asOf}" (not a calendar date)`);
  }
  return new Date(start + DAY_MS - 1);
}

export interface CandleQuery {
  instrumentId: string;
  interval: Interval;
  from?: string;
  to?: string;
  /**
   * Point-in-time cut-off (`YYYY-MM-DD`). When set, only rows observable by the
   * close of that UTC day are returned: `ts <= boundary` **and**
   * `ingested_at <= boundary`. A row whose bar date fits the window but was
   * ingested later is excluded — that is the whole point of the mode.
   */
  asOf?: string;
  limit?: number;
}

export async function getCandles(db: Db, query: CandleQuery): Promise<Candle[]> {
  const conditions = [
    eq(candles.instrumentId, query.instrumentId),
    eq(candles.interval, query.interval),
  ];
  // Timestamps are stored as UTC epoch milliseconds, so the ISO boundaries are
  // converted once here instead of being compared as strings.
  if (query.from) conditions.push(gte(candles.ts, new Date(query.from)));
  if (query.to) conditions.push(lte(candles.ts, new Date(query.to)));
  if (query.asOf) {
    const boundary = resolveAsOfBoundary(query.asOf);
    conditions.push(lte(candles.ts, boundary));
    // Arrival-time filter: without it, history that was back-filled after the
    // cut-off would leak into an "as of" read and make the report anachronistic.
    conditions.push(lte(candles.ingestedAt, boundary));
  }

  const rows = await db
    .select()
    .from(candles)
    .where(sql.join(conditions, sql` AND `))
    .orderBy(desc(candles.ts))
    .limit(query.limit ?? 5_000);

  return rows.reverse().map((row) => ({
    time: toIsoString(row.ts),
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
  }));
}

export interface LateIngestQuery {
  instrumentId: string;
  interval: Interval;
  /** Point-in-time cut-off (`YYYY-MM-DD`). */
  asOf: string;
}

/**
 * Counts bars inside the as-of window that the store learned *after* the cut-off.
 *
 * This is the evidence that a date cannot be reconstructed point-in-time even
 * when a snapshot exists: the bar covers a day inside the window, but it was
 * imported later, so a reader at the cut-off would not have seen it. An as-of
 * read silently excludes such rows; validation uses this count to say so out
 * loud instead of quietly computing on a smaller sample.
 */
export async function countLateIngestedCandles(db: Db, query: LateIngestQuery): Promise<number> {
  const boundary = resolveAsOfBoundary(query.asOf);
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(candles)
    .where(
      and(
        eq(candles.instrumentId, query.instrumentId),
        eq(candles.interval, query.interval),
        lte(candles.ts, boundary),
        gt(candles.ingestedAt, boundary),
      ),
    );
  return Number(row?.count ?? 0);
}

/** Chunk size for `IN (…)` lists; SQLite's parameter limit is 32k in practice. */
const ID_CHUNK = 500;

/**
 * Number of daily bars at or before an as-of date for a set of instruments.
 *
 * Snapshot coverage evidence: it answers "how much history did this store
 * actually hold for this universe on that day?", which is what makes a snapshot
 * checkable later instead of a bare assertion.
 */
export async function countDailyBarsUpTo(
  db: Db,
  instrumentIds: readonly string[],
  asOf: string,
): Promise<number> {
  if (instrumentIds.length === 0) return 0;
  const boundary = resolveAsOfBoundary(asOf);
  let total = 0;
  for (let offset = 0; offset < instrumentIds.length; offset += ID_CHUNK) {
    const chunk = instrumentIds.slice(offset, offset + ID_CHUNK);
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(candles)
      .where(
        and(
          inArray(candles.instrumentId, [...chunk]),
          eq(candles.interval, "1d"),
          lte(candles.ts, boundary),
        ),
      );
    total += Number(row?.count ?? 0);
  }
  return total;
}

export interface CandleUniverseEntry {
  id: string;
  symbol: string;
}

/**
 * Resolves the universe a snapshot should freeze.
 *
 * - With `symbols`, the store looks each one up (case-insensitively normalised
 *   upstream) and reports the ones it does not know, so the caller can 404
 *   instead of registering a snapshot full of phantom coverage.
 * - Without `symbols`, the universe defaults to every **cn equity** instrument,
 *   which is the market the validation page targets.
 *
 * Rows are ordered by symbol so the universe hash is stable across calls.
 */
export async function resolveUniverse(
  db: Db,
  symbols?: readonly string[],
): Promise<{ entries: CandleUniverseEntry[]; unknown: string[] }> {
  if (symbols && symbols.length > 0) {
    const wanted = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()))].filter(
      (symbol) => symbol.length > 0,
    );
    const rows: CandleUniverseEntry[] = [];
    for (let offset = 0; offset < wanted.length; offset += ID_CHUNK) {
      const chunk = wanted.slice(offset, offset + ID_CHUNK);
      const found = await db
        .select({ id: instruments.id, symbol: instruments.symbol })
        .from(instruments)
        .where(inArray(instruments.symbol, chunk))
        .orderBy(asc(instruments.symbol));
      rows.push(...found);
    }
    const known = new Set(rows.map((row) => row.symbol));
    return { entries: rows, unknown: wanted.filter((symbol) => !known.has(symbol)) };
  }

  const rows = await db
    .select({ id: instruments.id, symbol: instruments.symbol })
    .from(instruments)
    .where(and(eq(instruments.market, "cn"), eq(instruments.assetClass, "equity")))
    .orderBy(asc(instruments.symbol));
  return { entries: rows, unknown: [] };
}

export async function countCandles(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(candles);
  return Number(row?.count ?? 0);
}

/** A bounded index range per symbol, in one SQLite snapshot. Daily timestamps are UTC dates. */
export interface DailyWindow {
  symbol: string;
  name: string;
  sector: string | null;
  bars: [timestamp: number, close: number, volume: number][];
}
export async function dailyWindows(db: Db, market: string, count: number): Promise<DailyWindow[]> {
  if (!Number.isSafeInteger(count) || count < 2 || count > 61)
    throw new RangeError("Invalid daily window");
  const rows = await db.all<[string, string, string | null, string]>(sql`
  SELECT i.symbol,i.name,coalesce(nullif(ii.industry,''),nullif(i.sector,'')),
    (SELECT json_group_array(json_array(ts,close,volume)) FROM (
      SELECT ts,close,volume FROM candles
      WHERE instrument_id=i.id AND interval='1d' ORDER BY ts DESC LIMIT ${count}
    ))
  FROM instruments i LEFT JOIN instrument_industries ii ON ii.symbol=i.symbol
  WHERE i.market=${market} AND i.asset_class=${market === "crypto" ? "crypto" : "equity"} ORDER BY i.symbol
 `);
  return rows.map(([symbol, name, sector, raw]) => ({
    symbol,
    name,
    sector,
    bars: JSON.parse(raw).reverse(),
  }));
}
