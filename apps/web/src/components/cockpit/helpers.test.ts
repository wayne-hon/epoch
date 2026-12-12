import { describe, expect, it } from "vitest";
import type { MarketBoardRow } from "@/lib/queries";
import {
  boardDirection,
  buildLadderGroups,
  DEFAULT_BOARD_SORT,
  filterBoardRows,
  groupShare,
  hasTurnover,
  highestStreak,
  sortBoardRows,
} from "./helpers";

function row(
  symbol: string,
  consecutive: number,
  changePct = 0.1,
  turnover?: number,
): MarketBoardRow {
  return {
    symbol,
    name: `name-${symbol}`,
    price: 10,
    changePct,
    limitPct: 0.1,
    limitPrice: 11,
    consecutive,
    ...(turnover === undefined ? {} : { turnover }),
  };
}

const rows: MarketBoardRow[] = [
  row("600001.SH", 1, 0.1),
  row("600002.SH", 3, 0.1),
  row("600003.SH", 2, 0.05),
  row("600004.SH", 4, 0.1, 0.08),
];

describe("cockpit helpers", () => {
  it("keeps A-share tone: up is up regardless of magnitude", () => {
    expect(boardDirection(0.1)).toBe("up");
    expect(boardDirection(-0.1)).toBe("down");
    expect(boardDirection(0)).toBe("flat");
  });

  it("searches by symbol or name", () => {
    expect(filterBoardRows(rows, "60000")).toHaveLength(4);
    expect(filterBoardRows(rows, "name-600002")).toHaveLength(1);
    expect(filterBoardRows(rows, "  ")).toHaveLength(4);
    expect(filterBoardRows(rows, "603")).toHaveLength(0);
  });

  it("sorts by streak desc by default, with change as the tie-break", () => {
    expect(DEFAULT_BOARD_SORT).toEqual({ key: "consecutive", direction: "desc" });
    expect(sortBoardRows(rows, DEFAULT_BOARD_SORT).map((item) => item.consecutive)).toEqual([
      4, 3, 2, 1,
    ]);
    expect(sortBoardRows(rows, { key: "change", direction: "asc" })[0]?.symbol).toBe("600003.SH");
  });

  it("buckets the ladder into 3+, 2 and 1 board groups", () => {
    const groups = buildLadderGroups(rows);
    expect(groups.map((group) => group.key)).toEqual(["thirdPlus", "second", "first"]);
    expect(groups[0]?.rows.map((item) => item.symbol)).toEqual(["600004.SH", "600002.SH"]);
    expect(groups[1]?.rows.map((item) => item.symbol)).toEqual(["600003.SH"]);
    expect(groups[2]?.rows.map((item) => item.symbol)).toEqual(["600001.SH"]);
  });

  it("returns empty buckets instead of dropping rungs", () => {
    const groups = buildLadderGroups([]);
    expect(groups.map((group) => group.rows.length)).toEqual([0, 0, 0]);
    expect(highestStreak([])).toEqual({ count: 0, row: null });
  });

  it("reports the peak streak and its carrier", () => {
    expect(highestStreak(rows).count).toBe(4);
    expect(highestStreak(rows).row?.symbol).toBe("600004.SH");
  });

  it("only offers the turnover column when a ratio exists", () => {
    expect(hasTurnover(rows)).toBe(true);
    expect(hasTurnover([row("600001.SH", 1)])).toBe(false);
  });

  it("scales ladder bars against the largest group", () => {
    const groups = buildLadderGroups(rows);
    expect(groupShare(2, groups)).toBe(1);
    expect(groupShare(1, groups)).toBe(0.5);
    expect(groupShare(0, groups)).toBe(0);
  });
});
