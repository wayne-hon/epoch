import { describe, expect, it } from "vitest";
import type { MarketMapBreadthData, MarketMapData } from "@/lib/queries";
import type { BreadthBucket } from "./desk-model";
import {
  binSlotIndex,
  breadthRowsFromBins,
  breadthRowsFromDeskBreadth,
  type IndustryRankRow,
  industryRowsFromGroups,
  industryRowsFromMap,
  mapAverageChange,
  mapBreadthRows,
  mapBreadthTotals,
  mapNodeCount,
  mapTreemapGroups,
  parseBinBoundary,
  sortIndustryRows,
  topIndustryRows,
} from "./market-map-model";
import type { TreemapGroupInput } from "./treemap-model";
import { layoutTreemap } from "./treemap-model";

const BIN_LABELS = [
  "≤-7%",
  "-7%~-5%",
  "-5%~-3%",
  "-3%~-1%",
  "-1%~+1%",
  "+1%~+3%",
  "+3%~+5%",
  "+5%~+7%",
  "≥+7%",
];

function industry(
  name: string,
  changePercent: number,
  nodeCount = 10,
  leaderPercent = changePercent + 0.02,
): IndustryRankRow {
  return {
    industry: name,
    changePercent,
    nodeCount,
    leader: {
      symbol: `${name}-L`,
      name: `${name} leader`,
      changePercent: leaderPercent,
    },
  };
}

function mapData(overrides: Partial<MarketMapData> = {}): MarketMapData {
  return {
    asOf: "2026-12-05",
    source: "stored",
    weightBasis: "volume",
    covered: null,
    groups: [
      {
        industry: "Banks",
        changePercent: 0.012,
        nodes: [
          {
            symbol: "600036.SH",
            name: "CMB",
            price: 42,
            changePercent: 0.01,
            amount: 9_000,
            marketCap: null,
            floatMarketCap: null,
          },
          {
            symbol: "601398.SH",
            name: "ICBC",
            price: 6,
            changePercent: 0.014,
            amount: 5_000,
            marketCap: null,
            floatMarketCap: null,
          },
        ],
      },
      {
        industry: "Coal",
        changePercent: -0.02,
        nodes: [
          {
            symbol: "601088.SH",
            name: "China Shenhua",
            price: 40,
            changePercent: -0.02,
            amount: 7_000,
            marketCap: null,
            floatMarketCap: null,
          },
        ],
      },
    ],
    breadth: {
      bins: BIN_LABELS.map((bucket, index) => ({ bucket, count: index + 1 })),
      up: 120,
      down: 150,
      flat: 10,
    },
    industries: [
      {
        industry: "Banks",
        changePercent: 0.012,
        nodeCount: 2,
        leader: { symbol: "601398.SH", name: "ICBC", changePercent: 0.014 },
      },
      { industry: "Coal", changePercent: -0.02, nodeCount: 1, leader: null },
    ],
    total: 3,
    ...overrides,
  };
}

describe("market-width bins", () => {
  it("reads the sign of a printed bucket label", () => {
    expect(parseBinBoundary("≤-7%")).toBeCloseTo(-0.07, 9);
    expect(parseBinBoundary("+3%~+5%")).toBeCloseTo(0.03, 9);
    expect(parseBinBoundary("-1%~+1%")).toBeCloseTo(-0.01, 9);
    expect(parseBinBoundary("flat")).toBeNull();
  });

  it("maps wire labels onto the nine canonical slots", () => {
    expect(binSlotIndex("≤-7%")).toBe(0);
    expect(binSlotIndex("-7%~-5%")).toBe(1);
    expect(binSlotIndex("-1%~+1%")).toBe(4);
    expect(binSlotIndex("+3%~+5%")).toBe(6);
    expect(binSlotIndex("≥+7%")).toBe(8);
    expect(binSlotIndex("unknown")).toBeNull();
  });

  it("maps a full set of bins in wire order and keeps missing slots null", () => {
    const rows = breadthRowsFromBins(
      BIN_LABELS.map((bucket, index) => ({ bucket, count: index + 1 })),
    );
    expect(rows).toHaveLength(9);
    expect(rows.map((row) => row.count)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(rows[0]?.labelKey).toBe("home.map.bin.down7");
    expect(rows[8]?.labelKey).toBe("home.map.bin.up7");

    const partial = breadthRowsFromBins([
      { bucket: "-7%~-5%", count: 4 },
      { bucket: "+5%~+7%", count: 2 },
    ]);
    expect(partial.map((row) => row.count)).toEqual([
      null,
      4,
      null,
      null,
      null,
      null,
      null,
      2,
      null,
    ]);
  });

  it("falls back to positional order for nine unparseable labels", () => {
    const unparseable = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const rows = breadthRowsFromBins(
      unparseable.map((bucket, index) => ({ bucket, count: index })),
    );
    expect(rows.map((row) => row.count)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("keeps the fallback histogram's tone classes for the old buckets", () => {
    const buckets: BreadthBucket[] = [
      { key: "limitUp", labelKey: "home.pools.limitUp", count: 12, tone: "rise" },
      { key: "broken", labelKey: "home.pools.broken", count: 3, tone: "warning" },
    ];
    const rows = breadthRowsFromDeskBreadth(buckets);
    expect(rows[0]?.barClass).toBe("bg-down/75");
    expect(rows[1]?.barClass).toBe("bg-warning/75");
    expect(rows[1]?.count).toBe(3);
  });

  it("prefers the map's up/down/flat totals and falls back to overview breadth", () => {
    expect(
      mapBreadthTotals(mapData().breadth, { advancing: 1, declining: 2, unchanged: 3 }),
    ).toEqual({ up: 120, down: 150, flat: 10 });
    const emptyBreadth: MarketMapBreadthData = { bins: [], up: 0, down: 0, flat: 0 };
    expect(mapBreadthTotals(emptyBreadth, { advancing: 7, declining: 8, unchanged: 9 })).toEqual({
      up: 7,
      down: 8,
      flat: 9,
    });
    expect(mapBreadthTotals(null, null)).toEqual({ up: null, down: null, flat: null });
    expect(mapBreadthRows(null)).toEqual([]);
  });
});

describe("industry ranking", () => {
  it("orders by change, then group size, then name", () => {
    const rows = [
      industry("Alpha", 0.01, 2),
      industry("Beta", 0.03, 1),
      industry("Gamma", 0.01, 9),
      industry("Delta", 0.01, 9),
    ];
    expect(sortIndustryRows(rows).map((row) => row.industry)).toEqual([
      "Beta",
      "Delta",
      "Gamma",
      "Alpha",
    ]);
  });

  it("adopts the map's own summary rows", () => {
    const rows = industryRowsFromMap(mapData().industries);
    expect(rows.map((row) => row.industry)).toEqual(["Banks", "Coal"]);
    expect(rows[0]?.leader?.symbol).toBe("601398.SH");
    expect(rows[1]?.leader).toBeNull();
    expect(industryRowsFromMap(undefined)).toEqual([]);
  });

  it("derives an equal-weighted ranking from fallback treemap groups", () => {
    const groups: TreemapGroupInput[] = [
      {
        key: "pool:limit_up",
        label: "Limit-up",
        nodes: [
          { symbol: "A", name: "A", price: 1, changePercent: 0.1, weight: null },
          { symbol: "B", name: "B", price: 1, changePercent: 0.02, weight: null },
          { symbol: "C", name: "C", price: 1, changePercent: -0.04, weight: null },
        ],
      },
      {
        key: "empty",
        label: "Empty",
        nodes: [],
      },
    ];
    const rows = industryRowsFromGroups(groups);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.industry).toBe("Limit-up");
    expect(rows[0]?.nodeCount).toBe(3);
    expect(rows[0]?.changePercent).toBeCloseTo((0.1 + 0.02 - 0.04) / 3, 9);
    expect(rows[0]?.leader?.symbol).toBe("A");
  });

  it("caps the table at the requested row count", () => {
    const rows = [industry("A", 0.01), industry("B", 0.02), industry("C", 0.03)];
    expect(topIndustryRows(rows, 2).map((row) => row.industry)).toEqual(["A", "B"]);
    expect(topIndustryRows(rows, 0)).toEqual([]);
  });
});

describe("map treemap conversion", () => {
  it("namespaces groups, keeps the amount as the area weight and defaults to CNY", () => {
    const groups = mapTreemapGroups(mapData());
    expect(groups.map((group) => group.key)).toEqual(["map:Banks", "map:Coal"]);
    expect(groups[0]?.label).toBe("Banks");
    expect(groups[0]?.nodes[0]?.weight).toBe(9_000);
    expect(groups[0]?.nodes[1]?.weight).toBe(5_000);
    expect(groups[1]?.nodes[0]?.weight).toBe(7_000);
    expect(groups[0]?.nodes[0]?.currency).toBe("CNY");
    expect(groups[0]?.nodes[0]?.price).toBe(42);
  });

  it("falls back to equal squares when the amount column is sparse", () => {
    const data = mapData();
    const sparse = {
      weightBasis: data.weightBasis,
      groups: data.groups.map((group) => ({
        ...group,
        nodes: group.nodes.map((node, index) => ({
          ...node,
          amount: index === 0 ? node.amount : null,
        })),
      })),
    };
    const groups = mapTreemapGroups(sparse);
    expect(groups.flatMap((group) => group.nodes).map((node) => node.weight)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("counts and averages the painted stocks", () => {
    const data = mapData();
    expect(mapNodeCount(data.groups)).toBe(3);
    expect(mapAverageChange(data.groups)).toBeCloseTo((0.01 + 0.014 - 0.02) / 3, 9);
    expect(mapNodeCount([])).toBe(0);
    expect(mapAverageChange([])).toBe(0);
  });

  it("lays out a whole-market payload (31 groups · 296 tiles) inside the column", () => {
    const groups = Array.from({ length: 31 }, (_, groupIndex) => ({
      key: `map:industry-${groupIndex}`,
      label: `industry-${groupIndex}`,
      nodes: Array.from(
        { length: 9 + (groupIndex % 2) + (groupIndex < 2 ? 1 : 0) },
        (_, nodeIndex) => ({
          symbol: `60${String(groupIndex * 10 + nodeIndex).padStart(4, "0")}.SH`,
          name: `Stock ${groupIndex}-${nodeIndex}`,
          price: 10 + nodeIndex,
          changePercent: (nodeIndex - 4) / 100,
          weight: 1_000 + (groupIndex % 5) * 100 + nodeIndex,
          currency: "CNY",
        }),
      ),
    }));
    const totalNodes = groups.reduce((sum, group) => sum + group.nodes.length, 0);
    expect(totalNodes).toBe(296);

    const layout = layoutTreemap(groups, { width: 980, height: 900, headerHeight: 16, gap: 2 });
    expect(layout.groups).toHaveLength(31);
    const tiles = layout.groups.flatMap((group) => group.tiles);
    expect(tiles).toHaveLength(296);
    for (const { rect } of tiles) {
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(980 + 0.5);
      expect(rect.y + rect.height).toBeLessThanOrEqual(900 + 0.5);
    }
  });
});
