import { AssetClassSchema, type InstrumentSummary } from "@epoch/core";
import { sql } from "drizzle-orm";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";
import { readDailySummaryRows, readModelStatus } from "./daily-read-model";

/**
 * Bulk quote projection.
 *
 * One pass over the daily candles with a window function yields the last two
 * closes (for change), the day's range and the trailing 30 closes for inline
 * sparklines. This is deliberately SQL rather than N+1 queries: the dashboard
 * renders every tracked instrument at once.
 *
 * The SQLite port keeps the same shape and runs a single query, but returns the
 * ranked rows (instrument × the newest ≤30 bars) and pivots them in JS. The
 * Postgres version aggregated with `FILTER` + `array_agg(... ORDER BY ts)`,
 * which SQLite does not have in that form.
 *
 * **Scale note (measured 2026-12-08)**: this used to rank the *whole* candles
 * table with `row_number() OVER (PARTITION BY instrument_id ORDER BY ts DESC)`.
 * With 296 instruments that was fine; after the full-market backfill (6.2M daily
 * bars) the sort cost ~3.2s per call and every dashboard request paid it. The
 * query now finds each instrument's 30th-newest ts through the primary key
 * (instrument_id, interval, ts) and joins that bounded range: 216ms for the same
 * 157k rows. `COALESCE(..., 0)` keeps newly listed symbols (fewer than 30 bars)
 * and suspended ones (old last bar) correct.
 */

const SUMMARY_QUERY = (market?: string) => sql`
  SELECT
    i.id,
    i.symbol,
    i.name,
    i.market,
    i.exchange,
    i.board,
    i.currency,
    i.asset_class,
    i.sector,
    i.country,
    i.shares_outstanding,
    i.lot_size,
    i.price_limit_pct,
    i.created_at,
    r.ts,
    r.high,
    r.low,
    r.close,
    r.volume
  FROM instruments i
  LEFT JOIN candles r
    ON r.instrument_id = i.id
   AND r.interval = '1d'
   AND r.ts >= COALESCE((
         SELECT x.ts FROM candles x
         WHERE x.instrument_id = i.id AND x.interval = '1d'
         ORDER BY x.ts DESC
         LIMIT 1 OFFSET 29
       ), 0)
  ${market ? sql`WHERE i.market = ${market}` : sql``}
  ORDER BY i.symbol ASC, r.ts ASC
`;

interface InstrumentMeta {
  id: string;
  symbol: string;
  name: string;
  market: string;
  exchange: string;
  board: string | null;
  currency: string;
  assetClass: string;
  sector: string | null;
  country: string | null;
  sharesOutstanding: number | null;
  lotSize: number;
  priceLimitPct: number | null;
  createdAt: number;
}

interface BarRow {
  ts: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SummaryEntry {
  meta: InstrumentMeta;
  bars: BarRow[];
}

function num(value: unknown, fallback = 0): number {
  if (value == null) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function numOrNull(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function strOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

/** Builds the API summary from the instrument metadata plus its newest bars. */
export function toSummary(entry: SummaryEntry): InstrumentSummary {
  const { meta, bars } = entry;
  const latest = bars.at(-1);
  const previous = bars.at(-2);

  const price = latest?.close ?? 0;
  const previousClose = previous?.close ?? price;
  const change = price - previousClose;

  return {
    id: meta.id,
    symbol: meta.symbol,
    name: meta.name,
    market: meta.market,
    exchange: meta.exchange,
    board: meta.board,
    currency: meta.currency,
    assetClass: AssetClassSchema.parse(meta.assetClass),
    sector: meta.sector,
    country: meta.country,
    sharesOutstanding: meta.sharesOutstanding,
    lotSize: meta.lotSize,
    priceLimitPct: meta.priceLimitPct,
    createdAt: toIsoString(meta.createdAt),
    quote: {
      price,
      previousClose,
      change,
      changePercent: previousClose === 0 ? 0 : change / previousClose,
      dayHigh: latest?.high ?? price,
      dayLow: latest?.low ?? price,
      volume: latest?.volume ?? 0,
      updatedAt: latest ? toIsoString(latest.ts) : toIsoString(meta.createdAt),
    },
    sparkline: bars.map((bar) => bar.close),
  };
}

/**
 * Every tracked instrument with its latest quote, ordered by symbol.
 *
 * Fast path: the `instrument_daily_read_model` materialisation (one 5.2k-row
 * scan, ~3ms) maintained by `writeBars`. The candle-scan query stays as the
 * fallback so a store that was seeded/repaired outside `writeBars` still reads
 * correctly — `readModelStatus` refuses a model older than the candle table.
 */
export async function listInstrumentSummaries(
  db: Db,
  market?: string,
): Promise<InstrumentSummary[]> {
  const status = await readModelStatus(db);
  if (status.fresh) {
    return fastSummariesFromReadModel(await readDailySummaryRows(db, market));
  }
  return rowsToSummaries(await db.all<unknown[]>(SUMMARY_QUERY(market)));
}

/**
 * Builds summaries straight from the read model rows.
 *
 * Columns: 0–13 instrument metadata, then latest ts/high/low/close/volume,
 * previous close and the closes JSON. That is exactly what the API summary
 * exposes, so no intermediate bar objects are allocated (30× fewer objects than
 * the candle-scan path for the same 5.2k instruments).
 */
function fastSummariesFromReadModel(rows: readonly (readonly unknown[])[]): InstrumentSummary[] {
  const summaries: InstrumentSummary[] = [];
  for (const row of rows) {
    const closes = parseCloses(row[20]);
    summaries.push(buildSummary(row, closes));
  }
  return summaries;
}

/** Parses the read model's closes JSON; malformed data degrades to empty. */
function parseCloses(raw: unknown): number[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
  } catch {
    return [];
  }
}

/** One InstrumentSummary directly from a read-model row. */
function buildSummary(row: readonly unknown[], closes: readonly number[]): InstrumentSummary {
  const latestTs = num(row[14]);
  const latestHigh = num(row[15]);
  const latestLow = num(row[16]);
  const latestClose = num(row[17]);
  const latestVolume = num(row[18]);
  const previousClose = row[19] == null ? null : num(row[19]);
  const price = latestClose;
  const prev = previousClose ?? price;
  const change = price - prev;
  const sparkline = closes.length > 0 ? [...closes] : [price];
  return {
    id: String(row[0] ?? ""),
    symbol: String(row[1] ?? ""),
    name: String(row[2] ?? ""),
    market: String(row[3] ?? ""),
    exchange: String(row[4] ?? ""),
    board: strOrNull(row[5]),
    currency: String(row[6] ?? ""),
    assetClass: AssetClassSchema.parse(String(row[7] ?? "equity")),
    sector: strOrNull(row[8]),
    country: strOrNull(row[9]),
    sharesOutstanding: numOrNull(row[10]),
    lotSize: Number(row[11]) || 1,
    priceLimitPct: numOrNull(row[12]),
    createdAt: toIsoString(new Date(num(row[13]))),
    quote: {
      price,
      previousClose: prev,
      change,
      changePercent: prev === 0 ? 0 : change / prev,
      dayHigh: latestHigh,
      dayLow: latestLow,
      volume: latestVolume,
      updatedAt:
        latestTs > 0 ? toIsoString(new Date(latestTs)) : toIsoString(new Date(num(row[13]))),
    },
    sparkline,
  };
}

/**
 * Row → summary mapper for both sources.
 *
 * The first 14 columns are instrument metadata in both cases. `sparkline` mode
 * puts the newest ≤30 bars in column 14 as JSON; the candle-scan mode puts each
 * bar on its own row (columns 14–18), which is why the mapper has two branches.
 */
function rowsToSummaries(rows: readonly (readonly unknown[])[]): InstrumentSummary[] {
  const byId = new Map<string, SummaryEntry>();

  for (const row of rows) {
    const id = String(row[0] ?? "");
    let entry = byId.get(id);
    if (!entry) {
      entry = {
        meta: {
          id,
          symbol: String(row[1] ?? ""),
          name: String(row[2] ?? ""),
          market: String(row[3] ?? ""),
          exchange: String(row[4] ?? ""),
          board: strOrNull(row[5]),
          currency: String(row[6] ?? ""),
          assetClass: String(row[7] ?? ""),
          sector: strOrNull(row[8]),
          country: strOrNull(row[9]),
          sharesOutstanding: numOrNull(row[10]),
          lotSize: Number(row[11]) || 1,
          priceLimitPct: numOrNull(row[12]),
          createdAt: numOrNull(row[13]) ?? 0,
        },
        bars: [],
      };
      byId.set(id, entry);
    }
    if (row[14] != null) {
      entry.bars.push({
        ts: num(row[14]),
        high: num(row[15]),
        low: num(row[16]),
        close: num(row[17]),
        volume: num(row[18]),
      });
    }
  }

  return [...byId.values()].map(toSummary);
}
