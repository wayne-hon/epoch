import type { MarketBoardRow } from "@/lib/queries";
import type { SignalDirection } from "@/lib/workbench";

/**
 * Pure derivations for the cockpit.
 *
 * Kept out of the components so the sorting, searching and ladder bucketing can
 * be unit-tested without a DOM: the numbers on this page are derived, and the
 * grouping rules are exactly what a reviewer must be able to read.
 */

export type CockpitTab = "limitUp" | "broken" | "strong" | "streak" | "review";

/**
 * Tab order: the three vendor pools first (the page's primary question), then
 * the derived ladder and the review shell.
 */
export const COCKPIT_TABS: readonly CockpitTab[] = [
  "limitUp",
  "broken",
  "strong",
  "streak",
  "review",
];

export type BoardSortKey = "change" | "consecutive" | "symbol";

export type BoardSort = { key: BoardSortKey; direction: "asc" | "desc" };

/** Streak height first: the ladder question ("谁连板最高") is the primary one. */
export const DEFAULT_BOARD_SORT: BoardSort = { key: "consecutive", direction: "desc" };

/** A-share tone: red means up, green means down (see `changeToneClass`). */
export function boardDirection(changePct: number): SignalDirection {
  if (changePct > 0.0001) return "up";
  if (changePct < -0.0001) return "down";
  return "flat";
}

/** Case-insensitive symbol/name search; empty query keeps every row. */
export function filterBoardRows(rows: readonly MarketBoardRow[], query: string): MarketBoardRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter(
    (row) => row.symbol.toLowerCase().includes(needle) || row.name.toLowerCase().includes(needle),
  );
}

export function sortBoardRows(rows: readonly MarketBoardRow[], sort: BoardSort): MarketBoardRow[] {
  const sign = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const primary = compareBy(a, b, sort.key);
    return primary !== 0 ? primary * sign : compareBy(a, b, "change") * -1;
  });
}

function compareBy(a: MarketBoardRow, b: MarketBoardRow, key: BoardSortKey): number {
  switch (key) {
    case "symbol":
      return a.symbol.localeCompare(b.symbol);
    case "change":
      return a.changePct - b.changePct;
    case "consecutive":
      return a.consecutive - b.consecutive;
  }
}

/** Ladder buckets, lowest group last so the visual ladder descends. */
export type LadderGroupKey = "first" | "second" | "thirdPlus";

export const LADDER_GROUPS: readonly LadderGroupKey[] = ["thirdPlus", "second", "first"];

export interface LadderGroup {
  key: LadderGroupKey;
  rows: MarketBoardRow[];
}

/**
 * Groups limit-up rows by consecutive boards: `1`, `2`, `>=3`.
 *
 * Rows keep their streak order (longest first) so every group reads as a ranked
 * list; an empty group is still returned so the UI can render an explicit
 * empty state instead of silently dropping a rung.
 */
export function buildLadderGroups(rows: readonly MarketBoardRow[]): LadderGroup[] {
  const ranked = [...rows].sort(
    (a, b) => b.consecutive - a.consecutive || b.changePct - a.changePct,
  );
  const bucket = (key: LadderGroupKey, matches: (row: MarketBoardRow) => boolean): LadderGroup => ({
    key,
    rows: ranked.filter(matches),
  });
  return [
    bucket("thirdPlus", (row) => row.consecutive >= 3),
    bucket("second", (row) => row.consecutive === 2),
    bucket("first", (row) => row.consecutive === 1),
  ];
}

export interface StreakPeak {
  count: number;
  row: MarketBoardRow | null;
}

/** Highest streak and the strongest name carrying it (null when there are none). */
export function highestStreak(rows: readonly MarketBoardRow[]): StreakPeak {
  let peak: StreakPeak = { count: 0, row: null };
  for (const row of rows) {
    if (row.consecutive > peak.count) peak = { count: row.consecutive, row };
  }
  return peak;
}

/** True when at least one row carries a usable turnover ratio. */
export function hasTurnover(rows: readonly MarketBoardRow[]): boolean {
  return rows.some((row) => typeof row.turnover === "number" && Number.isFinite(row.turnover));
}

/** Group count as a share of the largest group, `0..1` (bar widths). */
export function groupShare(count: number, groups: readonly LadderGroup[]): number {
  const largest = Math.max(...groups.map((group) => group.rows.length), 1);
  return Math.min(1, count / largest);
}
