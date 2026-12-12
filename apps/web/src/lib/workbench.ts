import type { AssetClass, InstrumentSummary } from "@epoch/core";
import { instrumentsQuery, overviewQuery } from "@/lib/queries";

/**
 * Research workbench data seam.
 *
 * The workbench never calls `fetch` or composes URLs by hand: it reuses the
 * `queryOptions` factories from `lib/queries.ts` so cache keys, cookies and
 * invalidation stay identical to every other page. The only thing this module
 * adds is the toolbar refresh cadence, which has to override the shared
 * `refetchInterval`.
 */
export const WORKBENCH_LIMIT = 200;

export const workbenchUniverseQuery = (market: string, cadence: RefreshCadence = "30s") => ({
  ...instrumentsQuery({ market, limit: WORKBENCH_LIMIT }),
  refetchInterval: cadenceToInterval(cadence),
});

export const workbenchOverviewQuery = (market: string, cadence: RefreshCadence = "30s") => ({
  ...overviewQuery(market),
  refetchInterval: cadenceToInterval(cadence),
});

export const REFRESH_CADENCES = [
  { value: "10s", ms: 10_000 },
  { value: "30s", ms: 30_000 },
  { value: "60s", ms: 60_000 },
] as const;

export type RefreshCadence = (typeof REFRESH_CADENCES)[number]["value"] | "off";

export function cadenceToInterval(cadence: RefreshCadence): number | false {
  if (cadence === "off") return false;
  return REFRESH_CADENCES.find((item) => item.value === cadence)?.ms ?? false;
}

/** Toolbar view tabs: "all" plus the three signal states. */
export type WorkbenchView = "all" | SignalLevel;

export type SignalLevel = "hot" | "warm" | "cold";
export type SignalDirection = "up" | "down" | "flat";

export type WorkbenchRow = {
  instrument: InstrumentSummary;
  /** Notional turnover: `price × volume` (the quote carries unit volume). */
  turnover: number;
  /** Turnover relative to the universe median; `1` means median activity. */
  turnoverMultiple: number;
  /** 30-bar sparkline return, e.g. `0.08` = +8%. */
  momentum: number;
  /** Intraday amplitude relative to the previous close. */
  amplitude: number;
  /** Close position inside today's high-low range, `0..1`. */
  rangePosition: number;
  /** Composite 0-100 trigger strength. */
  strength: number;
  level: SignalLevel;
  direction: SignalDirection;
};

const MOMENTUM_FULL = 0.12;
const THRUST_FULL = 0.05;
const ACTIVITY_FULL = 3;
const HOT_THRESHOLD = 68;
const WARM_THRESHOLD = 42;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[middle - 1] ?? upper;
  return (lower + upper) / 2;
}

/** Return of the trailing 30-bar sparkline, robust to empty/sparse series. */
function sparklineMomentum(values: readonly number[]): number {
  const points = values.filter((value) => Number.isFinite(value));
  const first = points.at(0);
  const last = points.at(-1);
  if (first === undefined || last === undefined || first === 0) return 0;
  return last / first - 1;
}

/**
 * Derives one signal row from an instrument summary.
 *
 * The API contract exposes a 30-bar price sparkline and today's quote only, so
 * the composite strength deliberately mixes three observable dimensions
 * (trend, thrust, activity) instead of inventing fundamentals. The turnover
 * nuance is called out in the table header and the inspector footnote.
 */
export function deriveWorkbenchRow(
  instrument: InstrumentSummary,
  universeMedianTurnover: number,
): WorkbenchRow {
  const { quote, sparkline } = instrument;
  const turnover = quote.price * quote.volume;
  const turnoverMultiple = universeMedianTurnover > 0 ? turnover / universeMedianTurnover : 0;
  const momentum = sparklineMomentum(sparkline);
  const amplitude =
    quote.previousClose > 0 ? (quote.dayHigh - quote.dayLow) / quote.previousClose : 0;
  const dayRange = quote.dayHigh - quote.dayLow;
  const rangePosition = dayRange > 0 ? clamp01((quote.price - quote.dayLow) / dayRange) : 0.5;

  const trendScore = clamp01(Math.abs(momentum) / MOMENTUM_FULL);
  const thrustScore = clamp01(Math.abs(quote.changePercent) / THRUST_FULL);
  const activityScore = clamp01(turnoverMultiple / ACTIVITY_FULL);
  const strength = Math.round(100 * (0.4 * trendScore + 0.35 * thrustScore + 0.25 * activityScore));

  const direction: SignalDirection =
    quote.changePercent > 0.0001 ? "up" : quote.changePercent < -0.0001 ? "down" : "flat";

  return {
    instrument,
    turnover,
    turnoverMultiple,
    momentum,
    amplitude,
    rangePosition,
    strength,
    level: strength >= HOT_THRESHOLD ? "hot" : strength >= WARM_THRESHOLD ? "warm" : "cold",
    direction,
  };
}

/** Maps every instrument summary into a dense, sortable workbench row. */
export function buildWorkbenchRows(instruments: readonly InstrumentSummary[]): WorkbenchRow[] {
  const turnovers = instruments.map(
    (instrument) => instrument.quote.price * instrument.quote.volume,
  );
  const medianTurnover = median(turnovers);
  return instruments.map((instrument) => deriveWorkbenchRow(instrument, medianTurnover));
}

export type WorkbenchSortKey =
  | "symbol"
  | "name"
  | "price"
  | "change"
  | "turnover"
  | "turnoverMultiple"
  | "strength";

export type SortDirection = "asc" | "desc";

export type WorkbenchSort = { key: WorkbenchSortKey; direction: SortDirection };

export type WorkbenchFilters = {
  query: string;
  assetClass: AssetClass | "all";
  view: WorkbenchView;
};

/** Applies the toolbar filters without touching the selected row. */
export function filterWorkbenchRows(
  rows: readonly WorkbenchRow[],
  { query, assetClass, view }: WorkbenchFilters,
): WorkbenchRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    const { instrument } = row;
    if (assetClass !== "all" && instrument.assetClass !== assetClass) return false;
    if (view !== "all" && row.level !== view) return false;
    if (!needle) return true;
    return (
      instrument.symbol.toLowerCase().includes(needle) ||
      instrument.name.toLowerCase().includes(needle) ||
      (instrument.sector ?? "").toLowerCase().includes(needle) ||
      instrument.exchange.toLowerCase().includes(needle)
    );
  });
}

export function sortWorkbenchRows(
  rows: readonly WorkbenchRow[],
  { key, direction }: WorkbenchSort,
): WorkbenchRow[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => compareRows(a, b, key) * sign);
}

function compareRows(a: WorkbenchRow, b: WorkbenchRow, key: WorkbenchSortKey): number {
  switch (key) {
    case "symbol":
      return a.instrument.symbol.localeCompare(b.instrument.symbol);
    case "name":
      return a.instrument.name.localeCompare(b.instrument.name);
    case "price":
      return a.instrument.quote.price - b.instrument.quote.price;
    case "change":
      return a.instrument.quote.changePercent - b.instrument.quote.changePercent;
    case "turnover":
      return a.turnover - b.turnover;
    case "turnoverMultiple":
      return a.turnoverMultiple - b.turnoverMultiple;
    case "strength":
      return a.strength - b.strength;
  }
}

/** Default sort: strongest signal first, the workbench's primary question. */
export const DEFAULT_WORKBENCH_SORT: WorkbenchSort = { key: "strength", direction: "desc" };

/**
 * A-share colour convention: red means up, green means down.
 *
 * The shared tokens were authored with the western mapping (`text-up` is the
 * green token), so the classes are intentionally swapped here. Flip this single
 * helper if the product ever adopts an international colour setting.
 */
export function changeToneClass(direction: SignalDirection): string {
  if (direction === "up") return "text-down";
  if (direction === "down") return "text-up";
  return "text-muted";
}
