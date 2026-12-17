import { formatPrice } from "@epoch/core";
import type { MarketPoolRow } from "@/lib/queries";
/* -------------------------------------------------------------------------- */
/* Columns and cell formatting                                                 */
/* -------------------------------------------------------------------------- */

export type PoolColumn =
  | "name"
  | "price"
  | "change"
  | "boardCount"
  | "sealTime"
  | "sealAmount"
  | "brokenCount"
  | "turnoverRate"
  | "amount";

/** Columns every pool row always carries. */
export const POOL_BASE_COLUMNS: readonly PoolColumn[] = ["name", "price", "change"];

/**
 * Columns for the current pool rows.
 *
 * A column appears only when at least one row carries the field, so the
 * broken-limit pool shows 炸板次数 while the strong pool does not, and the
 * table never renders a column of empty dashes.
 */
export function poolColumns(rows: readonly MarketPoolRow[]): PoolColumn[] {
  const columns: PoolColumn[] = [...POOL_BASE_COLUMNS];
  const has = (predicate: (row: MarketPoolRow) => boolean) => rows.some(predicate);

  if (has((row) => isFiniteNonNegative(row.boardCount))) columns.push("boardCount");
  if (has((row) => Boolean(row.firstSealTime) || Boolean(row.lastSealTime))) {
    columns.push("sealTime");
  }
  if (has((row) => isFiniteNonNegative(row.sealAmount))) columns.push("sealAmount");
  if (has((row) => isFiniteNonNegative(row.brokenCount))) columns.push("brokenCount");
  if (has((row) => isFiniteNonNegative(row.turnoverRate))) columns.push("turnoverRate");
  if (has((row) => isFiniteNonNegative(row.amount))) columns.push("amount");
  return columns;
}

/** The em dash shown for an absent field; data, not translated copy. */
export const POOL_CELL_PLACEHOLDER = "—";

function isFiniteNonNegative(value: number | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function compact(value: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

/**
 * `HH:MM:SS` → `HH:MM`. The second is noise in a table whose other columns are
 * prices; a seal printed at 09:31:02 reads as 09:31.
 */
export function formatPoolClock(value: string | undefined): string {
  return value ? value.slice(0, 5) : POOL_CELL_PLACEHOLDER;
}

/** First → last seal clock, collapsing to one value when they agree. */
export function formatPoolSealTime(row: MarketPoolRow): string {
  const first = row.firstSealTime ? formatPoolClock(row.firstSealTime) : null;
  const last = row.lastSealTime ? formatPoolClock(row.lastSealTime) : null;
  if (first && last) return first === last ? first : `${first}–${last}`;
  return first ?? last ?? POOL_CELL_PLACEHOLDER;
}

/** CNY amount in the reader's compact unit (亿/万 in zh-CN, M/B in en). */
export function formatPoolAmount(value: number | undefined, locale: string): string {
  return isFiniteNonNegative(value) ? compact(value as number, locale) : POOL_CELL_PLACEHOLDER;
}

/** Turnover rate, a ratio on the wire, as a plain percentage (no +/- sign). */
export function formatPoolRate(value: number | undefined, locale: string): string {
  if (!isFiniteNonNegative(value)) return POOL_CELL_PLACEHOLDER;
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 2,
  }).format(value as number);
}

/** Board count / broken count: a small integer, dash when absent. */
export function formatPoolCount(value: number | undefined): string {
  return isFiniteNonNegative(value) ? String(Math.round(value as number)) : POOL_CELL_PLACEHOLDER;
}

/** Every formatted cell of one row, ready to render. */
export interface PoolRowCells {
  price: string;
  boardCount: string;
  sealTime: string;
  sealAmount: string;
  brokenCount: string;
  turnoverRate: string;
  amount: string;
}

/**
 * Formats one row once. The caller passes the active locale because compact
 * numbers and percentages must follow it (zh-CN: 1.2亿, en: 120M).
 */
export function formatPoolRow(row: MarketPoolRow, locale: string): PoolRowCells {
  return {
    price: formatPrice(row.price, "CNY"),
    boardCount: formatPoolCount(row.boardCount),
    sealTime: formatPoolSealTime(row),
    sealAmount: formatPoolAmount(row.sealAmount, locale),
    brokenCount: formatPoolCount(row.brokenCount),
    turnoverRate: formatPoolRate(row.turnoverRate, locale),
    amount: formatPoolAmount(row.amount, locale),
  };
}
export { latestPoolDay as latestTradingDay } from "@epoch/core";
export function shanghaiDateKey(now = new Date()) {
  return new Date(now.getTime() + 28800000).toISOString().slice(0, 10);
}
