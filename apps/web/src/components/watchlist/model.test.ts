import { describe, expect, it } from "vitest";
import {
  buildWatchlistRows,
  type ChartPanelRef,
  chunkSymbols,
  closeChartPanel,
  createLocalGroup,
  deleteWatchlistGroup,
  deriveTurnoverRate,
  EMPTY_WATCHLIST_STATE,
  freshestVendorClock,
  groupStats,
  moveWatchlistSymbol,
  nextPanelLayout,
  nextWatchlistSort,
  openChartPanel,
  panelGridStyle,
  parseLocalWatchlistState,
  renameWatchlistGroup,
  resolveWatchlistGroups,
  setChartPanelPeriod,
  sortWatchlistRows,
  sparklineToneFlag,
  vendorClock,
  type WatchlistSymbolRow,
  watchlistSymbols,
} from "./model";

const apiGroups = [
  {
    id: "api-a",
    name: "Core",
    market: "cn",
    isFeatured: true,
    symbols: ["600519.SH", "000001.SZ"],
  },
  {
    id: "api-b",
    name: "Banks",
    market: "cn",
    isFeatured: false,
    symbols: ["600036.SH"],
  },
];

function row(partial: Partial<WatchlistSymbolRow>): WatchlistSymbolRow {
  return {
    symbol: "000001.SZ",
    name: "Ping An Bank",
    price: 12,
    change: 0.1,
    changePercent: 0.01,
    amount: 1_000,
    volume: 100,
    turnoverRate: 0.002,
    trend: [],
    cached: false,
    currency: "CNY",
    ...partial,
  };
}

describe("local watchlist overlay", () => {
  it("returns the server groups unchanged when no local edit exists", () => {
    const groups = resolveWatchlistGroups(apiGroups, EMPTY_WATCHLIST_STATE);
    expect(groups.map((group) => group.id)).toEqual(["api-a", "api-b"]);
    expect(groups[0]?.symbols).toEqual(["600519.SH", "000001.SZ"]);
    expect(groups[0]?.source).toBe("api");
  });

  it("appends locally created groups after the server ones", () => {
    const state = createLocalGroup(EMPTY_WATCHLIST_STATE, "  Watch  ", "local-1");
    const groups = resolveWatchlistGroups(apiGroups, state);
    expect(groups.map((group) => group.name)).toEqual(["Core", "Banks", "Watch"]);
    expect(groups[2]?.source).toBe("local");
    expect(groups[2]?.symbols).toEqual([]);
  });

  it("renames server groups and locally created groups in one place", () => {
    let state = renameWatchlistGroup(EMPTY_WATCHLIST_STATE, "api-a", "Blue chips");
    state = createLocalGroup(state, "Watch", "local-1");
    state = renameWatchlistGroup(state, "local-1", "Ideas");
    const groups = resolveWatchlistGroups(apiGroups, state);
    expect(groups[0]?.name).toBe("Blue chips");
    expect(groups[2]?.name).toBe("Ideas");
  });

  it("hides a deleted server group while keeping the others", () => {
    const state = deleteWatchlistGroup(EMPTY_WATCHLIST_STATE, "api-b");
    const groups = resolveWatchlistGroups(apiGroups, state);
    expect(groups.map((group) => group.id)).toEqual(["api-a"]);
  });

  it("drops a deleted local group without recording a server deletion", () => {
    let state = createLocalGroup(EMPTY_WATCHLIST_STATE, "Temp", "local-1");
    state = deleteWatchlistGroup(state, "local-1");
    expect(state.created).toEqual([]);
    expect(state.deleted).toEqual([]);
  });

  it("moves a symbol from its server group into a local group once", () => {
    let state = createLocalGroup(EMPTY_WATCHLIST_STATE, "Watch", "local-1");
    state = moveWatchlistSymbol(state, "000001.SZ", "local-1");
    state = moveWatchlistSymbol(state, "000001.SZ", "local-1");
    const groups = resolveWatchlistGroups(apiGroups, state);
    expect(groups[0]?.symbols).toEqual(["600519.SH"]);
    expect(groups[2]?.symbols).toEqual(["000001.SZ"]);
  });

  it("removing a symbol from every group clears it on both sides", () => {
    const state = moveWatchlistSymbol(EMPTY_WATCHLIST_STATE, "600036.SH", null);
    const groups = resolveWatchlistGroups(apiGroups, state);
    expect(groups[1]?.symbols).toEqual([]);
  });

  it("ignores a move whose target group no longer exists", () => {
    let state = deleteWatchlistGroup(EMPTY_WATCHLIST_STATE, "api-b");
    state = moveWatchlistSymbol(state, "600519.SH", "api-b");
    const groups = resolveWatchlistGroups(apiGroups, state);
    expect(groups.flatMap((group) => group.symbols)).toEqual(["000001.SZ"]);
  });

  it("parses a persisted overlay defensively", () => {
    expect(parseLocalWatchlistState(null)).toEqual(EMPTY_WATCHLIST_STATE);
    expect(parseLocalWatchlistState("not json")).toEqual(EMPTY_WATCHLIST_STATE);
    expect(parseLocalWatchlistState('{"version":2}')).toEqual(EMPTY_WATCHLIST_STATE);

    const parsed = parseLocalWatchlistState(
      JSON.stringify({
        version: 1,
        created: [{ id: "local-1", name: " Watch " }, { id: 7 }],
        renames: { "api-a": " Blue ", "api-b": "" },
        deleted: ["api-c", 42],
        moves: { "600519.SH": "local-1", bad: 1 },
      }),
    );
    expect(parsed.created).toEqual([{ id: "local-1", name: "Watch" }]);
    expect(parsed.renames).toEqual({ "api-a": "Blue" });
    expect(parsed.deleted).toEqual(["api-c"]);
    expect(parsed.moves).toEqual({ "600519.SH": "local-1" });
  });
});

describe("group statistics", () => {
  it("averages only priced constituents and splits the direction counts", () => {
    const stats = groupStats([
      { changePercent: 0.02, amount: 100 },
      { changePercent: -0.01, amount: 50 },
      { changePercent: 0, amount: null },
      { changePercent: null, amount: 25 },
    ]);
    expect(stats.count).toBe(4);
    expect(stats.priced).toBe(3);
    expect(stats.avgChangePercent).toBeCloseTo(0.0033333, 6);
    expect({ up: stats.up, down: stats.down, flat: stats.flat }).toEqual({
      up: 1,
      down: 1,
      flat: 1,
    });
    expect(stats.totalAmount).toBe(175);
  });

  it("returns null aggregates when no constituent carries data", () => {
    const stats = groupStats([{ changePercent: null, amount: null }]);
    expect(stats.avgChangePercent).toBeNull();
    expect(stats.totalAmount).toBeNull();
    expect(stats.priced).toBe(0);
  });

  it("reports an empty group without inventing a zero average", () => {
    const stats = groupStats([]);
    expect(stats).toEqual({
      count: 0,
      priced: 0,
      avgChangePercent: null,
      up: 0,
      down: 0,
      flat: 0,
      totalAmount: null,
    });
  });
});

describe("row assembly", () => {
  it("prefers the live quote and derives turnover from shares", () => {
    const rows = buildWatchlistRows({
      symbols: ["600519.SH"],
      quotes: new Map([
        [
          "600519.SH",
          { price: 1500, prevClose: 1485, changePercent: 0.01, amount: 900, volume: 5 },
        ],
      ]),
      names: new Map([["600519.SH", "Kweichow Moutai"]]),
      tiles: new Map([["600519.SH", { price: 1400, changePercent: 0.5 }]]),
      trends: new Map([["600519.SH", [1, 2, 3]]]),
      shares: new Map([["600519.SH", 10]]),
    });
    expect(rows[0]?.price).toBe(1500);
    expect(rows[0]?.changePercent).toBe(0.01);
    expect(rows[0]?.turnoverRate).toBe(0.5);
    expect(rows[0]?.cached).toBe(false);
    expect(rows[0]?.trend).toEqual([1, 2, 3]);
  });

  it("falls back to the cached tile and flags the row", () => {
    const rows = buildWatchlistRows({
      symbols: ["600519.SH"],
      quotes: new Map(),
      names: new Map(),
      tiles: new Map([["600519.SH", { price: 1400, changePercent: 0.5 }]]),
      trends: new Map(),
      shares: new Map(),
    });
    expect(rows[0]?.price).toBe(1400);
    expect(rows[0]?.changePercent).toBe(0.5);
    expect(rows[0]?.cached).toBe(true);
    expect(rows[0]?.name).toBe("600519.SH");
    expect(rows[0]?.amount).toBeNull();
    expect(rows[0]?.turnoverRate).toBeNull();
  });

  it("derives turnover only from positive finite inputs", () => {
    expect(deriveTurnoverRate(100, 1000)).toBe(0.1);
    expect(deriveTurnoverRate(0, 1000)).toBe(0);
    expect(deriveTurnoverRate(100, 0)).toBeNull();
    expect(deriveTurnoverRate(null, 1000)).toBeNull();
    expect(deriveTurnoverRate(100, undefined)).toBeNull();
    expect(deriveTurnoverRate(Number.NaN, 1000)).toBeNull();
  });
});

describe("sorting", () => {
  const rows = [
    row({ symbol: "B", changePercent: 0.02, amount: 300, turnoverRate: 0.03 }),
    row({ symbol: "A", changePercent: null, amount: null, turnoverRate: null }),
    row({ symbol: "C", changePercent: -0.01, amount: 100, turnoverRate: 0.01 }),
  ];

  it("sorts by magnitude descending and keeps missing values last", () => {
    const sorted = sortWatchlistRows(rows, { key: "change", direction: "desc" });
    expect(sorted.map((entry) => entry.symbol)).toEqual(["B", "C", "A"]);
  });

  it("keeps missing values last while ascending too", () => {
    const sorted = sortWatchlistRows(rows, { key: "turnover", direction: "asc" });
    expect(sorted.map((entry) => entry.symbol)).toEqual(["C", "B", "A"]);
  });

  it("sorts by symbol and returns the server order when unsorted", () => {
    expect(
      sortWatchlistRows(rows, { key: "symbol", direction: "asc" }).map((e) => e.symbol),
    ).toEqual(["A", "B", "C"]);
    expect(sortWatchlistRows(rows, null).map((entry) => entry.symbol)).toEqual(["B", "A", "C"]);
  });

  it("flips direction when the active column is clicked again", () => {
    const first = nextWatchlistSort(null, "change");
    expect(first).toEqual({ key: "change", direction: "desc" });
    expect(nextWatchlistSort(first, "change")).toEqual({ key: "change", direction: "asc" });
    expect(nextWatchlistSort(first, "symbol")).toEqual({ key: "symbol", direction: "asc" });
  });
});

describe("chart panel layout", () => {
  const panels: ChartPanelRef[] = [
    { symbol: "A", name: "A", period: "1d" },
    { symbol: "B", name: "B", period: "1d" },
  ];

  it("opens up to four panels and evicts the oldest after that", () => {
    let current = panels;
    for (const symbol of ["C", "D", "E"]) {
      current = openChartPanel(current, { symbol, name: symbol, period: "1d" });
    }
    expect(current.map((panel) => panel.symbol)).toEqual(["B", "C", "D", "E"]);
  });

  it("does not duplicate an already open symbol", () => {
    const current = openChartPanel(panels, { symbol: "A", name: "A", period: "1w" });
    expect(current).toHaveLength(2);
  });

  it("closes one panel and leaves the rest in order", () => {
    expect(closeChartPanel(panels, "A").map((panel) => panel.symbol)).toEqual(["B"]);
  });

  it("switches the period of one panel only", () => {
    const current = setChartPanelPeriod(panels, "B", "1w");
    expect(current[0]?.period).toBe("1d");
    expect(current[1]?.period).toBe("1w");
  });

  it("toggles between an up/down and a left/right split", () => {
    expect(nextPanelLayout("rows")).toBe("cols");
    expect(nextPanelLayout("cols")).toBe("rows");
  });

  it("builds grid templates for both split directions", () => {
    expect(panelGridStyle("rows", 3)).toEqual({
      gridTemplateColumns: "minmax(0, 1fr)",
      gridTemplateRows: "repeat(3, minmax(0, 1fr))",
    });
    expect(panelGridStyle("cols", 2)).toEqual({
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
      gridTemplateRows: "minmax(0, 1fr)",
    });
    // A count above the cap is clamped, never rendered as a fifth track.
    expect(panelGridStyle("rows", 9).gridTemplateRows).toBe("repeat(4, minmax(0, 1fr))");
  });
});

describe("symbol plumbing", () => {
  it("unions symbols across groups in display order", () => {
    const groups = resolveWatchlistGroups(apiGroups, EMPTY_WATCHLIST_STATE);
    expect(watchlistSymbols(groups)).toEqual(["600519.SH", "000001.SZ", "600036.SH"]);
  });

  it("chunks symbols into request-sized batches without losing any", () => {
    const symbols = Array.from({ length: 45 }, (_, index) => `S${index}`);
    const chunks = chunkSymbols(symbols, 20);
    expect(chunks.map((chunk) => chunk.length)).toEqual([20, 20, 5]);
    expect(chunks.flat()).toEqual(symbols);
    expect(chunkSymbols([], 20)).toEqual([]);
  });

  it("normalises the vendor clock from both wire shapes", () => {
    expect(vendorClock("2026-12-04T15:30:10+08:00")).toBe("15:30:10");
    expect(vendorClock("15:30")).toBe("15:30");
    expect(vendorClock("closed")).toBeNull();
    expect(vendorClock(null)).toBeNull();
    expect(freshestVendorClock([{ time: "09:30:00" }, { time: "15:00:00" }, {}])).toBe("15:00:00");
  });

  it("flips the sparkline tone for the A-share convention", () => {
    // A rising window must use the red token, which `Sparkline` paints on false.
    expect(sparklineToneFlag([10, 12])).toBe(false);
    expect(sparklineToneFlag([12, 10])).toBe(true);
    expect(sparklineToneFlag([10])).toBe(false);
  });
});
