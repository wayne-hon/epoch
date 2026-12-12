/**
 * Pure view model for the five-level order book (五档盘口).
 *
 * The vendor returns levels in its own order and sizes in shares; an A-share
 * terminal shows 卖5 at the top and 买1 at the bottom, with sizes in 手. Both
 * transformations live here so the card only paints:
 *
 * - `askRows` / `bidRows` sort by price (best price first: the lowest ask is
 *   卖1, the highest bid is 买1) and re-rank, because the wire order is not part
 *   of the contract;
 * - `buildDepthBook` pads each side to five rows so a thin or limit-locked book
 *   keeps the card's height instead of jumping;
 * - `lotsFromShares` converts 股 → 手 (÷100, rounded) for display only;
 * - `depthSession` reuses the market calendar so polling happens only inside the
 *   two continuous-trading windows (and never on a weekend or holiday).
 *
 * Everything here is pure and unit-tested; the React card is a thin consumer.
 */
import { getMarketSessionStatus, type MarketSessionState } from "@epoch/core";
import type { DepthLevel, DepthSnapshot } from "@/lib/queries";
import { intradayTone, type PriceTone } from "./intraday-model";
import { hasNumber } from "./tone";

/** A-share terminals quote the book in five levels. */
export const DEPTH_LEVELS = 5;

/** One 手 = 100 股. The API reports shares, the terminal prints lots. */
export const SHARES_PER_LOT = 100;

/**
 * Shares → lots, rounded to the nearest lot.
 *
 * Missing or negative sizes become 0 instead of NaN so a partial row still
 * renders; a real 0-share level is preserved.
 */
export function lotsFromShares(shares: number): number {
  if (!hasNumber(shares) || shares <= 0) return 0;
  return Math.round(shares / SHARES_PER_LOT);
}

/** One rendered price level, already ranked from the best price on its side. */
export interface DepthRow {
  /** 1 = best price on that side (卖1 / 买1). */
  rank: number;
  price: number;
  /** Shares, as received from the API. */
  volume: number;
  /** Same size in 手, for display. */
  lots: number;
}

function toRows(
  levels: readonly DepthLevel[],
  compare: (left: DepthLevel, right: DepthLevel) => number,
): DepthRow[] {
  return levels
    .filter((level) => hasNumber(level.price) && level.price > 0)
    .filter((level) => hasNumber(level.volume) && level.volume >= 0)
    .slice()
    .sort(compare)
    .slice(0, DEPTH_LEVELS)
    .map((level, index) => ({
      rank: index + 1,
      price: level.price,
      volume: level.volume,
      lots: lotsFromShares(level.volume),
    }));
}

/** Asks, best (lowest) first: 卖1 … 卖5. */
export function askRows(levels: readonly DepthLevel[]): DepthRow[] {
  return toRows(levels, (left, right) => left.price - right.price);
}

/** Bids, best (highest) first: 买1 … 买5. */
export function bidRows(levels: readonly DepthLevel[]): DepthRow[] {
  return toRows(levels, (left, right) => right.price - left.price);
}

/** A book whose two sides are always five entries long (`null` = no level). */
export interface DepthBook {
  /** Index 0 = 卖1 … index 4 = 卖5. */
  asks: Array<DepthRow | null>;
  /** Index 0 = 买1 … index 4 = 买5. */
  bids: Array<DepthRow | null>;
}

function padToFive(rows: readonly DepthRow[]): Array<DepthRow | null> {
  return Array.from({ length: DEPTH_LEVELS }, (_, index) => rows[index] ?? null);
}

/**
 * Normalises a snapshot into two fixed-length sides.
 *
 * A symbol at limit-up has no asks and one with no quotes has neither side;
 * padding keeps 卖5…买1 slots visible so the card does not reflow every refresh.
 */
export function buildDepthBook(snapshot: DepthSnapshot): DepthBook {
  return {
    asks: padToFive(askRows(snapshot.asks)),
    bids: padToFive(bidRows(snapshot.bids)),
  };
}

/** One line of the card, in the order an A-share terminal prints it. */
export interface DepthDisplayRow {
  side: "ask" | "bid";
  level: DepthRow | null;
}

/**
 * Display order: 卖5 → 卖1, then 买1 → 买5.
 *
 * The two sides are separated by a slight gap in the card; the ranks are carried
 * on each row so the label always matches the price.
 */
export function depthDisplayRows(book: DepthBook): DepthDisplayRow[] {
  const asks = book.asks
    .slice()
    .reverse()
    .map((level): DepthDisplayRow => ({ side: "ask", level }));
  const bids = book.bids.map((level): DepthDisplayRow => ({ side: "bid", level }));
  return [...asks, ...bids];
}

/** Largest size across both sides, used to scale the depth bars in the card. */
export function depthSizeMax(book: DepthBook): number {
  let max = 0;
  for (const row of [...book.asks, ...book.bids]) {
    if (row && row.volume > max) max = row.volume;
  }
  return max;
}

/**
 * Direction of one level versus the previous close, for the A-share red/green
 * price colour. Without a usable previous close the level stays neutral rather
 * than guessing a direction.
 */
export function depthTone(price: number, prevClose?: number): PriceTone {
  if (!hasNumber(prevClose) || prevClose <= 0) return "flat";
  return intradayTone(price, prevClose);
}

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

/**
 * Snapshot instant as `HH:MM:SS` in the viewer's clock, or `null` when the value
 * is missing/unparseable. Used for the "updated at" line and the closed-state
 * "last snapshot" line.
 */
export function formatUpdateClock(value: string | number | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Exchange session as seen by the depth card. */
export interface DepthSession {
  phase: MarketSessionState;
  /** True only inside continuous trading (09:30–11:30 / 13:00–15:00 on trading days). */
  open: boolean;
  /** Exchange-local wall clock, `HH:MM`. */
  localTime: string;
  /** Next open/close (ISO-8601), when the calendar can compute one. */
  nextEventAt: string | null;
}

/**
 * Session phase for the depth card.
 *
 * The calendar is the same one the API uses (`getMarketSessionStatus`), so a
 * weekend, an exchange holiday and the 11:30–13:00 lunch break all stop the
 * 3–5 s refresh without any extra date logic in the component.
 */
export function depthSession(now: Date): DepthSession {
  const status = getMarketSessionStatus("cn", now);
  return {
    phase: status.status,
    open: status.status === "open",
    localTime: status.localTime,
    nextEventAt: status.nextEventAt,
  };
}
