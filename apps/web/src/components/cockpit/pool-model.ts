import { cnMarket, formatPrice, type MarketDefinition, marketTradingDays } from "@epoch/core";
import type { TranslationKey } from "@/lib/i18n";
import type { MarketPoolKey, MarketPoolRow, MarketPoolsResponse } from "@/lib/queries";

/**
 * Pure derivations behind the pool surfaces (cockpit + home sentiment block).
 *
 * The pools endpoint is a vendor block: which columns exist depends on the pool
 * (a broken-limit row carries `brokenCount`, a seal row carries `sealAmount`),
 * and a pool can be unavailable on a non-trading day. Keeping the column rules,
 * the cell formatting and the date bounds here makes them unit-testable and
 * guarantees the cockpit table and the home summary agree on what a row means.
 *
 * Only the three pools the product surfaces are modelled: `limit_up`, `broken`
 * and `strong`. `limit_down` / `new` are part of the API contract but have no
 * screen yet.
 */

/** Pool tabs, in display order. */
export const POOL_TABS = ["limit_up", "broken", "strong"] as const;
export type PoolTab = (typeof POOL_TABS)[number];

/** Tab label of each pool. */
export const POOL_LABEL_KEYS: Record<PoolTab, TranslationKey> = {
  limit_up: "cockpit.pool.limitUp",
  broken: "cockpit.pool.broken",
  strong: "cockpit.pool.strong",
};

/** Which pool a query must ask for; the cockpit tabs map onto this. */
export function poolKeyOf(tab: PoolTab): MarketPoolKey {
  return tab;
}

export function isPoolTab(value: string): value is PoolTab {
  return (POOL_TABS as readonly string[]).includes(value);
}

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

/* -------------------------------------------------------------------------- */
/* Sentiment summary (home)                                                    */
/* -------------------------------------------------------------------------- */

/** The three counts the home sentiment block shows; `null` = unavailable. */
export interface PoolsSummary {
  limitUp: number | null;
  broken: number | null;
  strong: number | null;
  /** True when at least one pool answered; otherwise the block shows a note. */
  available: boolean;
}

/** Row count of one pool block, or `null` when the pool could not be read. */
export function poolRowCount(response: MarketPoolsResponse | undefined): number | null {
  return response?.status === "ok" ? response.data.rows.length : null;
}

/**
 * Summarises the three queries behind the home sentiment block.
 *
 * An unavailable pool stays `null` rather than collapsing to 0: "we could not
 * read the pool" and "the pool is empty" are different statements, and the API
 * itself refuses to answer `ok` with zero rows.
 */
export function summarizePools(
  responses: Partial<Record<PoolTab, MarketPoolsResponse | undefined>>,
): PoolsSummary {
  const limitUp = poolRowCount(responses.limit_up);
  const broken = poolRowCount(responses.broken);
  const strong = poolRowCount(responses.strong);
  return {
    limitUp,
    broken,
    strong,
    available: limitUp !== null || broken !== null || strong !== null,
  };
}

/* -------------------------------------------------------------------------- */
/* Trading-date bounds                                                         */
/* -------------------------------------------------------------------------- */

const SHANGHAI_TIME_ZONE = "Asia/Shanghai";
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const LOOKBACK_DAYS = 45;
const MS_PER_DAY = 86_400_000;

/** `YYYY-MM-DD` on a wall-clock zone; `en-US` parts avoid locale-specific order. */
function localDateKey(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

/** UTC date key of a UTC-midnight instant, the unit `marketTradingDays` uses. */
function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Today's date on the exchange clock, `YYYY-MM-DD`. */
export function shanghaiDateKey(now = new Date()): string {
  return localDateKey(now, SHANGHAI_TIME_ZONE);
}

/**
 * Most recent trading day at or before "now".
 *
 * Weekdays are checked against the same exchange calendar the API uses
 * (`cnMarket.holidays`); the 45-day lookback comfortably spans the Spring
 * Festival break. The pool endpoint answers `unavailable` on a non-trading day,
 * so the date picker must never default to one.
 */
export function latestTradingDay(
  now = new Date(),
  definition: MarketDefinition = cnMarket.definition,
): string {
  const todayKey = shanghaiDateKey(now);
  const today = new Date(`${todayKey}T00:00:00.000Z`);
  const start = new Date(today.getTime() - LOOKBACK_DAYS * MS_PER_DAY);
  const days = marketTradingDays(start, today, definition);
  return utcDateKey(days[days.length - 1] ?? today);
}

/** `YYYY-MM-DD` shape check; the calendar answer is the API's job. */
export function isPoolDate(value: string): boolean {
  return DATE_KEY.test(value);
}

/**
 * Keeps a picked date inside the allowed range: a well-formed date is capped at
 * today, and anything malformed falls back to the latest trading day. The pool
 * route is a historical read, so future dates are a caller error (400) rather
 * than an empty answer.
 */
export function clampPoolDate(value: string, now = new Date()): string {
  const today = shanghaiDateKey(now);
  if (!isPoolDate(value)) return latestTradingDay(now);
  return value > today ? today : value;
}
