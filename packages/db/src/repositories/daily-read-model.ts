import { eq, sql } from "drizzle-orm";
import { candles } from "../schema/candles";
import { instrumentDailyReadModel } from "../schema/daily_read_model";
import { instruments } from "../schema/instruments";
import type { Db } from "../types";

/** One row of the materialised read model, as the repository works with it. */
export interface DailyReadModelRow {
  instrumentId: string;
  latestTs: number;
  latestOpen: number;
  latestHigh: number;
  latestLow: number;
  latestClose: number;
  latestVolume: number;
  prevClose: number | null;
  prevHigh: number | null;
  prevLow: number | null;
  prevVolume: number | null;
  /** Newest ≤30 bars, oldest first. */
  bars: Array<{
    ts: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
  updatedAt: number;
}

/** How many trailing bars the read model keeps (the summary's sparkline window). */
export const READ_MODEL_BARS = 30;

interface RawCandleRow {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function toBar(row: {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}): { ts: number; open: number; high: number; low: number; close: number; volume: number } {
  return {
    ts: Number(row.ts),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume),
  };
}

/**
 * Recompute the read model for a set of instruments.
 *
 * `writeBars` calls this after every committed batch, so the read model is a
 * faithful derivation rather than a second source of truth. One query per
 * instrument (`ORDER BY ts DESC LIMIT 30` on the primary key) keeps it cheap for
 * the batches the ingest actually produces.
 */
export async function refreshDailyReadModel(
  db: Db,
  instrumentIds: readonly string[],
  nowMs = Date.now(),
): Promise<number> {
  const unique = [...new Set(instrumentIds)];
  if (unique.length === 0) return 0;
  let refreshed = 0;
  for (const instrumentId of unique) {
    const rows = (await db
      .select()
      .from(candles)
      .where(sql`${candles.instrumentId} = ${instrumentId} AND ${candles.interval} = '1d'`)
      .orderBy(sql`${candles.ts} DESC`)
      .limit(READ_MODEL_BARS)) as unknown as RawCandleRow[];
    if (rows.length === 0) continue;
    const oldestFirst = rows.map(toBar).reverse();
    const latest = oldestFirst.at(-1) as (typeof oldestFirst)[number];
    const previous = oldestFirst.length > 1 ? oldestFirst.at(-2) : undefined;
    await db
      .insert(instrumentDailyReadModel)
      .values({
        instrumentId,
        latestTs: latest.ts,
        latestOpen: latest.open,
        latestHigh: latest.high,
        latestLow: latest.low,
        latestClose: latest.close,
        latestVolume: latest.volume,
        prevClose: previous?.close ?? null,
        prevHigh: previous?.high ?? null,
        prevLow: previous?.low ?? null,
        prevVolume: previous?.volume ?? null,
        sparkline: JSON.stringify(oldestFirst.map((bar) => bar.close)),
        updatedAt: nowMs,
      })
      .onConflictDoUpdate({
        target: instrumentDailyReadModel.instrumentId,
        set: {
          latestTs: latest.ts,
          latestOpen: latest.open,
          latestHigh: latest.high,
          latestLow: latest.low,
          latestClose: latest.close,
          latestVolume: latest.volume,
          prevClose: previous?.close ?? null,
          prevHigh: previous?.high ?? null,
          prevLow: previous?.low ?? null,
          prevVolume: previous?.volume ?? null,
          sparkline: JSON.stringify(oldestFirst.map((bar) => bar.close)),
          updatedAt: nowMs,
        },
      });
    refreshed += 1;
  }
  return refreshed;
}

/** Health of the read model against the candle table (used before trusting it). */
export interface ReadModelStatus {
  rows: number;
  /** Newest daily bar in `candles` (epoch ms), `null` on an empty store. */
  candlesMax: number | null;
  /** Newest derived bar (epoch ms), `null` when the model is empty. */
  modelMax: number | null;
  /** True when the model exists and is not older than the candle table. */
  fresh: boolean;
}

export async function readModelStatus(db: Db): Promise<ReadModelStatus> {
  const candleRow = await db
    .select({ value: sql<number | null>`max(${candles.ts})` })
    .from(candles)
    .where(eq(candles.interval, "1d"));
  const modelRow = await db
    .select({
      count: sql<number>`count(*)`,
      value: sql<number | null>`max(${instrumentDailyReadModel.latestTs})`,
    })
    .from(instrumentDailyReadModel);
  const candlesMax = candleRow[0]?.value ?? null;
  const rows = Number(modelRow[0]?.count ?? 0);
  const modelMax = modelRow[0]?.value ?? null;
  const fresh =
    rows > 0 && (candlesMax === null || (modelMax !== null && modelMax >= Number(candlesMax)));
  return { rows, candlesMax, modelMax, fresh };
}

/**
 * Read every instrument's materialised summary in one pass.
 *
 * Returns the same positional row shape as the legacy `SUMMARY_QUERY` so the
 * caller keeps one row→summary mapper: the first 14 columns are instrument
 * metadata, column 14 is the sparkline JSON string.
 */
export async function readDailySummaryRows(db: Db, market?: string): Promise<unknown[][]> {
  const rows = await db.all<unknown[]>(sql`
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
      m.latest_ts,
      m.latest_high,
      m.latest_low,
      m.latest_close,
      m.latest_volume,
      m.prev_close,
      m.sparkline
    FROM ${instruments} i
    JOIN ${instrumentDailyReadModel} m ON m.instrument_id = i.id
    ${market === undefined ? sql`` : sql`WHERE i.market = ${market}`}
    ORDER BY i.symbol ASC
  `);
  return rows;
}

/** Drop and rebuild the whole model from the candle table (one pass). */
export async function rebuildDailyReadModel(db: Db, nowMs = Date.now()): Promise<number> {
  const rows = await db.all<unknown[]>(sql`
    SELECT i.id, c.ts, c.open, c.high, c.low, c.close, c.volume
    FROM ${instruments} i
    JOIN ${candles} c
      ON c.instrument_id = i.id
     AND c.interval = '1d'
     AND c.ts >= COALESCE((
           SELECT x.ts FROM ${candles} x
           WHERE x.instrument_id = i.id AND x.interval = '1d'
           ORDER BY x.ts DESC
           LIMIT 1 OFFSET ${READ_MODEL_BARS - 1}
         ), 0)
    ORDER BY i.symbol ASC, c.ts ASC
  `);

  const byInstrument = new Map<string, RawCandleRow[]>();
  for (const raw of rows) {
    const instrumentId = String(raw[0] ?? "");
    if (instrumentId.length === 0) continue;
    const bar: RawCandleRow = {
      ts: Number(raw[1]),
      open: Number(raw[2]),
      high: Number(raw[3]),
      low: Number(raw[4]),
      close: Number(raw[5]),
      volume: Number(raw[6]),
    };
    const bucket = byInstrument.get(instrumentId);
    if (bucket === undefined) byInstrument.set(instrumentId, [bar]);
    else bucket.push(bar);
  }

  await db.transaction(async (tx) => {
    await tx.delete(instrumentDailyReadModel);
    for (const [instrumentId, bars] of byInstrument) {
      const latest = bars.at(-1);
      if (latest === undefined) continue;
      const previous = bars.at(-2);
      await tx.insert(instrumentDailyReadModel).values({
        instrumentId,
        latestTs: latest.ts,
        latestOpen: latest.open,
        latestHigh: latest.high,
        latestLow: latest.low,
        latestClose: latest.close,
        latestVolume: latest.volume,
        prevClose: previous?.close ?? null,
        prevHigh: previous?.high ?? null,
        prevLow: previous?.low ?? null,
        prevVolume: previous?.volume ?? null,
        sparkline: JSON.stringify(bars.map((bar) => bar.close)),
        updatedAt: nowMs,
      });
    }
  });
  return byInstrument.size;
}

/** Instrument ids that the given candle rows belong to (for incremental refresh). */
export async function instrumentIdsOfBars(
  db: Db,
  rows: readonly { instrumentId: string }[],
): Promise<string[]> {
  const unique = [...new Set(rows.map((row) => row.instrumentId))];
  if (unique.length === 0) return [];
  const known = await db
    .select({ id: instruments.id })
    .from(instruments)
    .where(
      sql`${instruments.id} IN (${sql.join(
        unique.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );
  return known.map((row) => row.id);
}
