/**
 * Pure viewport arithmetic for the one-screen market desk.
 *
 * The home page has no page scroll: its frame is exactly the viewport minus the
 * site header. The header height is measured at runtime (fonts/safe-area can
 * change it), but these helpers define the budget the layout is designed
 * against and are unit-tested so the "one screen" promise is not just a magic
 * number in a className:
 *
 * - `headerHeightFor` — the header's known height at each breakpoint;
 * - `frameHeight` / `deskBudget` — what is left for the columns;
 * - `splitHeight` — how a fixed budget becomes per-panel heights;
 * - `fitsViewport` — the acceptance rule used by the e2e suite.
 */

/** Header height from ≥1366px: only the 56px top row plus its 1px border. */
export const HEADER_HEIGHT_WIDE = 57;

/** Header height from 768–1365px: top row plus the 36px rolling nav row. */
export const HEADER_HEIGHT_MID = 93;

/** Minimum viewport width at which the desk renders as one fixed-height screen. */
export const DESK_MIN_WIDTH = 1024;

/** Minimum viewport width of the three-column layout. */
export const DESK_COLUMNS_MIN_WIDTH = 1024;

/** Outer padding of the desk frame (6px on every side). */
export const DESK_FRAME_PADDING = 6;

/** Height of the compact desk toolbar row (market tabs + datasource health). */
export const DESK_TOOLBAR_HEIGHT = 38;

/** Height of the watchlist ticker strip pinned to the bottom of the desk. */
export const DESK_TICKER_HEIGHT = 30;

/** Gap between the desk blocks. */
export const DESK_GAP = 6;

/**
 * Header height for a viewport width.
 *
 * Below `DESK_MIN_WIDTH` the desk is allowed to scroll, so `null` means "do not
 * fix the height". The phone header is collapsible and its height depends on
 * which groups are open, which is exactly why the phone layout is not budgeted.
 */
export function headerHeightFor(viewportWidth: number): number | null {
  if (viewportWidth >= 1366) return HEADER_HEIGHT_WIDE;
  if (viewportWidth >= DESK_MIN_WIDTH) return HEADER_HEIGHT_MID;
  return null;
}

/** Height of the desk frame: the viewport minus the header, never negative. */
export function frameHeight(viewportHeight: number, headerHeight: number): number {
  if (!Number.isFinite(viewportHeight) || !Number.isFinite(headerHeight)) return 0;
  return Math.max(0, viewportHeight - headerHeight);
}

/** Vertical space left for the three columns once the chrome is subtracted. */
export interface DeskBudget {
  /** Frame height (viewport − header). */
  frame: number;
  /** Toolbar + ticker + padding + gaps. */
  chrome: number;
  /** Height available to the three-column grid. */
  grid: number;
}

/**
 * Splits the frame into the fixed chrome and the grid.
 *
 * The toolbar sits above the grid and the ticker below it, so both are removed
 * before the grid gets what is left. `gaps` is the number of inter-block gaps in
 * the outer column (toolbar→grid and grid→ticker).
 */
export function deskBudget({
  viewportHeight,
  headerHeight,
  padding = DESK_FRAME_PADDING,
  toolbar = DESK_TOOLBAR_HEIGHT,
  ticker = DESK_TICKER_HEIGHT,
  gap = DESK_GAP,
  gaps = 2,
}: {
  viewportHeight: number;
  headerHeight: number;
  padding?: number;
  toolbar?: number;
  ticker?: number;
  gap?: number;
  gaps?: number;
}): DeskBudget {
  const frame = frameHeight(viewportHeight, headerHeight);
  const chrome = padding * 2 + toolbar + ticker + gap * gaps;
  return { frame, chrome, grid: Math.max(0, frame - chrome) };
}

/**
 * Splits `total` height into weighted parts separated by `gap`s.
 *
 * The result sums to `total` exactly (`total - gap × (parts - 1)` is shared by
 * weight), so a column built from these heights cannot grow the page by a
 * stray fractional pixel.
 */
export function splitHeight(total: number, weights: readonly number[], gap = DESK_GAP): number[] {
  const count = weights.length;
  if (count === 0) return [];
  if (!Number.isFinite(total) || total <= 0) return weights.map(() => 0);
  const usable = Math.max(0, total - gap * (count - 1));
  const weightSum = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
  if (weightSum <= 0) return weights.map(() => usable / count);
  return weights.map((weight) => (usable * Math.max(0, weight)) / weightSum);
}

/**
 * The acceptance rule for the one-screen promise: the document may not be taller
 * than the viewport. A 1px tolerance absorbs sub-pixel rounding in `100dvh`.
 */
export function fitsViewport(scrollHeight: number, innerHeight: number, tolerance = 1): boolean {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(innerHeight)) return false;
  return scrollHeight - innerHeight <= tolerance;
}

/** Rows of `rowHeight` that fit in `availableHeight`, within `min`/`max` bounds. */
export function rowsThatFit({
  availableHeight,
  rowHeight,
  min = 1,
  max = Number.POSITIVE_INFINITY,
}: {
  availableHeight: number;
  rowHeight: number;
  min?: number;
  max?: number;
}): number {
  if (!Number.isFinite(availableHeight) || availableHeight <= 0 || rowHeight <= 0) return min;
  return Math.max(min, Math.min(max, Math.floor(availableHeight / rowHeight)));
}
