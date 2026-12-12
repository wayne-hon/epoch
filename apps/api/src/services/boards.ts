import { type Db, schema } from "@epoch/db";
import { and, eq, gte } from "drizzle-orm";

/**
 * Limit-up board statistics derived from daily candles in our own database.
 *
 * This is deliberately a *derived* view, not an exchange feed: it says "the close
 * was at the price limit", which is what daily bars can prove. It cannot prove
 * that a limit order was still queued at the close (`封单`), so the API exposes
 * that limitation instead of faking depth data.
 */

export interface BoardBar {
  symbol: string;
  name: string;
  priceLimitPct: number | null;
  ts: number;
  high: number;
  close: number;
}

export interface BoardRow {
  symbol: string;
  name: string;
  price: number;
  changePct: number;
  limitPct: number;
  limitPrice: number;
  consecutive: number;
}

export interface BoardsSnapshot {
  asOf: string;
  tradingDate: string;
  universe: number;
  limitUp: BoardRow[];
  nearLimit: BoardRow[];
  broken: BoardRow[];
}

/** A-share default limit when the instrument row does not carry one. */
export function defaultLimitPct(symbol: string): number {
  const code = symbol.split(".")[0] ?? "";
  if (code.startsWith("300") || code.startsWith("688")) return 0.2;
  if (code.startsWith("8") || code.startsWith("4")) return 0.3;
  return 0.1;
}

function roundPrice(value: number): number {
  return Math.round(value * 100) / 100;
}

function latestBySymbol(bars: readonly BoardBar[]): Map<string, BoardBar[]> {
  const grouped = new Map<string, BoardBar[]>();
  for (const bar of bars) {
    const list = grouped.get(bar.symbol) ?? [];
    list.push(bar);
    grouped.set(bar.symbol, list);
  }
  for (const list of grouped.values()) list.sort((a, b) => a.ts - b.ts);
  return grouped;
}

function consecutiveLimitUps(series: readonly BoardBar[]): number {
  let count = 0;
  for (let index = series.length - 1; index > 0; index -= 1) {
    const bar = series[index] as BoardBar;
    const prev = series[index - 1] as BoardBar;
    if (prev.close <= 0) break;
    const limit = bar.priceLimitPct ?? defaultLimitPct(bar.symbol);
    const change = bar.close / prev.close - 1;
    if (change >= limit - 0.005) count += 1;
    else break;
  }
  return count;
}

function classify(
  series: readonly BoardBar[],
): { row: BoardRow; kind: "limitUp" | "nearLimit" | "broken" } | null {
  if (series.length < 2) return null;
  const last = series[series.length - 1] as BoardBar;
  const prev = series[series.length - 2] as BoardBar;
  if (prev.close <= 0) return null;

  const limitPct = last.priceLimitPct ?? defaultLimitPct(last.symbol);
  const limitPrice = roundPrice(prev.close * (1 + limitPct));
  const changePct = last.close / prev.close - 1;
  const atLimit = last.close >= limitPrice - 0.005;
  const touchedLimit = last.high >= limitPrice - 0.005;

  const row: BoardRow = {
    symbol: last.symbol,
    name: last.name,
    price: last.close,
    changePct: Number(changePct.toFixed(6)),
    limitPct,
    limitPrice,
    consecutive: atLimit ? consecutiveLimitUps(series) : 0,
  };

  if (atLimit) return { row, kind: "limitUp" };
  if (touchedLimit) return { row, kind: "broken" };
  if (changePct >= limitPct * 0.8) return { row, kind: "nearLimit" };
  return null;
}

/** Pure aggregation over daily bars, newest series last. */
export function computeBoards(
  bars: readonly BoardBar[],
  options: { asOf: string; maxRows?: number },
): BoardsSnapshot {
  const grouped = latestBySymbol(bars);
  const limitUp: BoardRow[] = [];
  const nearLimit: BoardRow[] = [];
  const broken: BoardRow[] = [];
  let tradingTs = 0;

  for (const series of grouped.values()) {
    const result = classify(series);
    if (!result) continue;
    tradingTs = Math.max(tradingTs, (series[series.length - 1] as BoardBar).ts);
    if (result.kind === "limitUp") limitUp.push(result.row);
    else if (result.kind === "broken") broken.push(result.row);
    else nearLimit.push(result.row);
  }

  const maxRows = options.maxRows ?? 200;
  const byChange = (a: BoardRow, b: BoardRow): number => b.changePct - a.changePct;
  limitUp.sort((a, b) => b.consecutive - a.consecutive || byChange(a, b));

  return {
    asOf: options.asOf,
    tradingDate: tradingTs === 0 ? "" : new Date(tradingTs).toISOString().slice(0, 10),
    universe: grouped.size,
    limitUp: limitUp.slice(0, maxRows),
    nearLimit: nearLimit.sort(byChange).slice(0, maxRows),
    broken: broken.sort(byChange).slice(0, maxRows),
  };
}

/** Loads the recent daily bars needed for the board calculation. */
export async function loadBoardBars(db: Db, days = 45): Promise<BoardBar[]> {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await db
    .select({
      symbol: schema.instruments.symbol,
      name: schema.instruments.name,
      priceLimitPct: schema.instruments.priceLimitPct,
      ts: schema.candles.ts,
      high: schema.candles.high,
      close: schema.candles.close,
    })
    .from(schema.candles)
    .innerJoin(schema.instruments, eq(schema.candles.instrumentId, schema.instruments.id))
    .where(
      and(
        eq(schema.candles.interval, "1d"),
        eq(schema.instruments.market, "cn"),
        gte(schema.candles.ts, since),
      ),
    )
    .orderBy(schema.candles.ts);

  return rows.map((row) => ({
    symbol: row.symbol,
    name: row.name,
    priceLimitPct: row.priceLimitPct,
    ts: row.ts.getTime(),
    high: row.high,
    close: row.close,
  }));
}
