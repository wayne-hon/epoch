import { asc, eq, sql } from "drizzle-orm";
import {
  type InstrumentIndustryRow,
  instrumentIndustries,
  type NewInstrumentIndustryRow,
} from "../schema/industries";
import { instruments } from "../schema/instruments";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * 行业分类仓库：读/写 `instrument_industries`，以及市场地图所需的一次性连接查询。
 *
 * 所有写入都是幂等的 upsert（`symbol` 是主键）：一次同步重跑不会产生副本，
 * 只会把 `updatedAt` 推到本次运行时刻。批量写入按块提交，避免 SQLite 参数上限
 * 和长事务。
 */

/** One symbol's current industry assignment, in the API's ISO-string shape. */
export interface InstrumentIndustry {
  symbol: string;
  industry: string;
  industryCode: string;
  subIndustry: string | null;
  source: string;
  /** Last sync write instant (ISO-8601). */
  updatedAt: string;
}

export function toInstrumentIndustry(row: InstrumentIndustryRow): InstrumentIndustry {
  return {
    symbol: row.symbol,
    industry: row.industry,
    industryCode: row.industryCode,
    subIndustry: row.subIndustry,
    source: row.source,
    updatedAt: toIsoString(row.updatedAt),
  };
}

/**
 * Idempotent bulk upsert of industry assignments.
 *
 * Returns the number of input rows handed to the database (chunked internally);
 * an empty input is a no-op. `updatedAt` defaults to the caller's value and
 * otherwise to "now", so a re-run always records the honest sync instant.
 */
export async function upsertInstrumentIndustries(
  db: Db,
  rows: readonly NewInstrumentIndustryRow[],
  chunkSize = 500,
): Promise<number> {
  if (rows.length === 0) return 0;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    if (chunk.length === 0) continue;
    await db
      .insert(instrumentIndustries)
      .values([...chunk])
      .onConflictDoUpdate({
        target: instrumentIndustries.symbol,
        set: {
          industry: sql`excluded.industry`,
          industryCode: sql`excluded.industry_code`,
          subIndustry: sql`excluded.sub_industry`,
          source: sql`excluded.source`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }
  return rows.length;
}

/** All assignments, ordered by symbol (stable for diffs and tests). */
export async function listInstrumentIndustries(db: Db): Promise<InstrumentIndustry[]> {
  const rows = await db
    .select()
    .from(instrumentIndustries)
    .orderBy(asc(instrumentIndustries.symbol));
  return rows.map(toInstrumentIndustry);
}

export async function findInstrumentIndustry(
  db: Db,
  symbol: string,
): Promise<InstrumentIndustry | null> {
  const [row] = await db
    .select()
    .from(instrumentIndustries)
    .where(eq(instrumentIndustries.symbol, symbol))
    .limit(1);
  return row ? toInstrumentIndustry(row) : null;
}

export async function countInstrumentIndustries(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(instrumentIndustries);
  return Number(row?.count ?? 0);
}

/** Coverage of a market's instruments by the industry table. */
export interface IndustryCoverage {
  /** Instruments of the market that have an industry row. */
  covered: number;
  /** Instruments of the market in total (the denominator). */
  total: number;
  /** Distinct industry names present among the market's covered instruments. */
  industries: number;
}

/**
 * Coverage statistics for one market.
 *
 * `covered` counts instruments with an industry row, `total` every instrument of
 * that market (including ETF/index rows the classification does not cover), and
 * `industries` the distinct industry names in the covered subset. This is the
 * number the sync script reports, so "296 只中多少有行业" is a storage fact.
 */
export async function countIndustryCoverage(db: Db, market = "cn"): Promise<IndustryCoverage> {
  const [totalRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(instruments)
    .where(eq(instruments.market, market));
  const [coveredRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(instruments)
    .innerJoin(instrumentIndustries, eq(instruments.symbol, instrumentIndustries.symbol))
    .where(eq(instruments.market, market));
  const [industryRow] = await db
    .select({ count: sql<number>`count(distinct ${instrumentIndustries.industry})` })
    .from(instruments)
    .innerJoin(instrumentIndustries, eq(instruments.symbol, instrumentIndustries.symbol))
    .where(eq(instruments.market, market));
  return {
    covered: Number(coveredRow?.count ?? 0),
    total: Number(totalRow?.count ?? 0),
    industries: Number(industryRow?.count ?? 0),
  };
}

/**
 * One instrument of a market joined with its industry and its two newest daily
 * closes — the single read the market map needs.
 */
export interface IndustryMarketRow {
  symbol: string;
  name: string;
  assetClass: string;
  /** Industry name; `null` for instruments the classification does not cover. */
  industry: string | null;
  industryCode: string | null;
  subIndustry: string | null;
  /** Newest daily bar clock (epoch ms); `null` when the instrument has no bar. */
  ts: number | null;
  close: number | null;
  /** Second-newest daily close; `null` when fewer than two bars exist. */
  prevClose: number | null;
  /** Newest bar volume in 股; `null` when unavailable. */
  volume: number | null;
  /** Total shares outstanding; `null` when the instrument has no share count. */
  sharesOutstanding: number | null;
}

/**
 * SQL for one market's instruments with industry + last two daily closes.
 *
 * One pass with a window function instead of N+1 reads: the map renders every
 * instrument at once. `LEFT JOIN`s keep instruments without an industry row or
 * without candles visible so the caller can count them honestly instead of
 * silently shrinking the universe.
 */
/**
 * Latest + previous daily close per instrument, for the market map.
 *
 * The previous version ranked the whole candles table with a window function
 * (`row_number() OVER (PARTITION BY instrument_id ORDER BY ts DESC)`). After the
 * full-market backfill that sort cost seconds on every request; the correlated
 * `MAX(ts)` lookups below ride the primary key (instrument_id, interval, ts) and
 * measured 45ms for 5,236 instruments.
 */
const INDUSTRY_MARKET_QUERY = (market: string) => sql`
  SELECT
    i.symbol AS symbol,
    i.name AS name,
    i.asset_class AS asset_class,
    ii.industry AS industry,
    ii.industry_code AS industry_code,
    ii.sub_industry AS sub_industry,
    l.ts AS latest_ts,
    l.close AS latest_close,
    p.close AS prev_close,
    l.volume AS latest_volume,
    i.shares_outstanding AS shares_outstanding
  FROM instruments i
  LEFT JOIN instrument_industries ii ON ii.symbol = i.symbol
  LEFT JOIN candles l
    ON l.instrument_id = i.id
   AND l.interval = '1d'
   AND l.ts = (SELECT MAX(x.ts) FROM candles x
               WHERE x.instrument_id = i.id AND x.interval = '1d')
  LEFT JOIN candles p
    ON p.instrument_id = i.id
   AND p.interval = '1d'
   AND p.ts = (SELECT MAX(y.ts) FROM candles y
               WHERE y.instrument_id = i.id AND y.interval = '1d' AND y.ts < l.ts)
  WHERE i.market = ${market}
  ORDER BY i.symbol ASC
`;

/** `null`/`undefined` → `null`; numeric strings are accepted defensively. */
function numberOrNull(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

/**
 * Read one market's industry/price snapshot (the market-map source).
 *
 * Rows are positional because the driver hands back arrays; the column order is
 * pinned by {@link INDUSTRY_MARKET_QUERY} and asserted by the repository test.
 */
export async function listIndustryMarketRows(db: Db, market = "cn"): Promise<IndustryMarketRow[]> {
  const rows = await db.all<unknown[]>(INDUSTRY_MARKET_QUERY(market));
  return rows.map((row) => ({
    symbol: String(row[0] ?? ""),
    name: String(row[1] ?? ""),
    assetClass: String(row[2] ?? ""),
    industry: stringOrNull(row[3]),
    industryCode: stringOrNull(row[4]),
    subIndustry: stringOrNull(row[5]),
    ts: numberOrNull(row[6]),
    close: numberOrNull(row[7]),
    prevClose: numberOrNull(row[8]),
    volume: numberOrNull(row[9]),
    sharesOutstanding: numberOrNull(row[10]),
  }));
}
