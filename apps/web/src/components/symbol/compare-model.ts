import type { Candle } from "@epoch/core";

/**
 * Multi-symbol overlay compare (up to four instruments on one normalised axis).
 *
 * Each series is converted to **cumulative % change from its own first close in
 * the window**: price levels differ by orders of magnitude, so comparing them on
 * one axis only makes sense after normalisation. The chart that paints these
 * series therefore uses a percentage price scale, while the main candlestick
 * chart keeps its price axis driven by the price series alone.
 *
 * Pure and unit-tested; the chart component only paints.
 */

/** Base symbol + three comparisons = the page's four-line budget. */
export const COMPARE_MAX_SYMBOLS = 4;

/** Trailing daily bars used for every series (≈ half a year). */
export const COMPARE_WINDOW_BARS = 120;

export interface ComparePoint {
  /** Business-day key (`YYYY-MM-DD`), matching the daily candle series. */
  time: string;
  /** Cumulative change from the series base, in percent (`1.23` = +1.23%). */
  value: number;
}

export interface CompareSeriesInput {
  symbol: string;
  candles: readonly Candle[];
}

export interface CompareSeries {
  symbol: string;
  points: ComparePoint[];
  /** Close of the first bar in the window (the 0% reference). */
  base: number;
  /** Cumulative change of the last bar, in percent. */
  change: number;
}

/**
 * Normalises one candle series to cumulative % change.
 *
 * Only the trailing `window` bars are used, and the base is the first close in
 * that window — so two symbols compared side by side share the same *range* in
 * sessions, not the same starting price level. Fewer than two usable bars
 * yields an empty series (nothing can be normalised).
 */
export function normalizeCandles(
  candles: readonly Candle[],
  window = COMPARE_WINDOW_BARS,
): ComparePoint[] {
  const slice = candles.slice(-Math.max(2, window));
  const points: ComparePoint[] = [];
  let base: number | null = null;
  for (const candle of slice) {
    if (!Number.isFinite(candle.close) || candle.close <= 0) continue;
    if (base === null) base = candle.close;
    points.push({
      time: candle.time.slice(0, 10),
      value: (candle.close / base - 1) * 100,
    });
  }
  return points;
}

/** Builds one normalised series, or `null` when the window is unusable. */
export function buildCompareSeries(
  input: CompareSeriesInput,
  window = COMPARE_WINDOW_BARS,
): CompareSeries | null {
  const points = normalizeCandles(input.candles, window);
  const firstClose = firstUsableClose(input.candles.slice(-Math.max(2, window)));
  const last = points.at(-1);
  if (firstClose === null || last === undefined) return null;
  return { symbol: input.symbol, points, base: firstClose, change: last.value };
}

function firstUsableClose(candles: readonly Candle[]): number | null {
  for (const candle of candles) {
    if (Number.isFinite(candle.close) && candle.close > 0) return candle.close;
  }
  return null;
}

/**
 * Canonicalises a typed symbol.
 *
 * `600519` gains the `.SH` suffix and `000001` gains `.SZ`; an already suffixed
 * A-share code is upper-cased. Non-numeric tickers (e.g. `AAPL`) are accepted as
 * upper-cased identifiers so the compare chart works outside A-shares too.
 * Returns `null` for anything that cannot be a symbol.
 */
export function normalizeSymbolInput(raw: string): string | null {
  const trimmed = raw.trim().toUpperCase();
  if (trimmed.length === 0) return null;
  const aShare = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(trimmed);
  if (aShare) {
    const code = aShare[1] as string;
    const suffix = aShare[2];
    if (suffix) return `${code}.${suffix}`;
    // 920xxx is the Beijing exchange's newer code block; the plain `9` prefix
    // otherwise belongs to Shanghai B-shares.
    if (code.startsWith("920")) return `${code}.BJ`;
    const head = code.slice(0, 1);
    if (head === "6" || head === "9") return `${code}.SH`;
    if (head === "0" || head === "3") return `${code}.SZ`;
    if (head === "4" || head === "8") return `${code}.BJ`;
    return null;
  }
  if (/^[A-Z][A-Z0-9.-]{0,15}$/.test(trimmed)) return trimmed;
  return null;
}

/**
 * Appends a comparison symbol, keeping the order and enforcing the cap.
 *
 * Duplicates (including the base symbol) are ignored; once the page has four
 * series the list is returned unchanged so the caller can surface the limit.
 */
export function addCompareSymbol(
  current: readonly string[],
  symbol: string,
  max = COMPARE_MAX_SYMBOLS,
): string[] {
  if (current.includes(symbol) || current.length >= max) return [...current];
  return [...current, symbol];
}

/** Removes one comparison symbol (no-op when absent). */
export function removeCompareSymbol(current: readonly string[], symbol: string): string[] {
  return current.filter((entry) => entry !== symbol);
}

/**
 * Colour slot for a series, assigned in stable order: the base symbol is always
 * slot 0, comparisons follow the order they were added. Slots cycle only if a
 * caller exceeds the four-symbol cap (which the UI prevents).
 */
export function compareColorIndex(symbols: readonly string[], symbol: string): number {
  return Math.max(0, symbols.indexOf(symbol));
}
