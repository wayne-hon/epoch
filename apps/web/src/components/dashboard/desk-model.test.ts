import type { InstrumentSummary } from "@epoch/core";
import { describe, expect, it } from "vitest";
import type {
  MarketBoardsResponse,
  MarketPoolRow,
  MarketPoolsResponse,
  MarketTreemapResponse,
} from "@/lib/queries";
import {
  breadthBarRatio,
  breadthBucketsFromOverview,
  breadthBucketsFromPools,
  buildFallbackTreemap,
  isCachedSource,
  maxBreadthCount,
  resolveBreadth,
  resolveTreemap,
  shortDate,
} from "./desk-model";

function poolRow(overrides: Partial<MarketPoolRow> & { symbol: string }): MarketPoolRow {
  return {
    name: `Name ${overrides.symbol}`,
    price: 10,
    changePercent: 0.1,
    ...overrides,
  };
}

function poolOk(rows: MarketPoolRow[], date = "2026-12-04"): MarketPoolsResponse {
  return { status: "ok", data: { pool: "limit_up", date, rows } };
}

type BoardsData = Extract<MarketBoardsResponse, { status: "ok" }>["data"];

function boards(overrides: Partial<BoardsData> = {}): MarketBoardsResponse {
  return {
    status: "ok",
    data: {
      asOf: "2026-12-04T08:00:00.000Z",
      tradingDate: "2026-12-04",
      universe: 296,
      limitUp: [],
      nearLimit: [],
      broken: [],
      ...overrides,
    },
  };
}

function instrument(overrides: {
  symbol: string;
  changePercent: number;
  volume?: number;
}): InstrumentSummary {
  return {
    id: `id-${overrides.symbol}`,
    symbol: overrides.symbol,
    name: `Name ${overrides.symbol}`,
    market: "cn",
    exchange: "SSE",
    board: "main",
    currency: "CNY",
    assetClass: "equity",
    sector: null,
    country: "CN",
    sharesOutstanding: null,
    lotSize: 100,
    priceLimitPct: 0.1,
    createdAt: "2026-01-01T00:00:00.000Z",
    quote: {
      price: 10,
      previousClose: 9,
      change: 1,
      changePercent: overrides.changePercent,
      dayHigh: 11,
      dayLow: 9,
      volume: overrides.volume ?? 1_000_000,
      updatedAt: "2026-12-04T08:00:00.000Z",
    },
    sparkline: [9, 10],
  };
}

describe("buildFallbackTreemap", () => {
  it("prefers the sentiment pools and keeps their amounts as weights", () => {
    const treemap = buildFallbackTreemap({
      pools: {
        limit_up: poolOk([
          poolRow({ symbol: "600001.SH", amount: 3_000 }),
          poolRow({ symbol: "600002.SH", sealAmount: 500 }),
        ]),
        strong: poolOk([], "2026-12-04"),
        broken: { status: "unavailable", note: "HTTP 502" },
      },
    });
    expect(treemap.source).toBe("pools");
    expect(treemap.asOf).toBe("2026-12-04");
    expect(treemap.groups).toHaveLength(1);
    expect(treemap.groups[0]?.labelKey).toBe("home.pools.limitUp");
    expect(treemap.groups[0]?.nodes.map((node) => node.weight)).toEqual([3_000, 500]);
  });

  it("falls back to the derived board snapshot when every pool is unavailable", () => {
    const treemap = buildFallbackTreemap({
      pools: { limit_up: { status: "unavailable", note: "HTTP 502" } },
      boards: boards({
        limitUp: [
          {
            symbol: "688146.SH",
            name: "A",
            price: 179.76,
            changePct: 0.2,
            limitPct: 0.2,
            limitPrice: 179.76,
            consecutive: 1,
            turnover: 0.05,
          },
        ],
        broken: [
          {
            symbol: "002281.SZ",
            name: "B",
            price: 123.7,
            changePct: 0.067,
            limitPct: 0.1,
            limitPrice: 127.46,
            consecutive: 0,
          },
        ],
      }),
    });
    expect(treemap.source).toBe("boards");
    expect(treemap.asOf).toBe("2026-12-04");
    expect(treemap.groups.map((group) => group.labelKey)).toEqual([
      "home.pools.limitUp",
      "home.pools.broken",
    ]);
  });

  it("falls back to the overview top movers last", () => {
    const treemap = buildFallbackTreemap({
      overview: {
        movers: {
          gainers: [instrument({ symbol: "600519.SH", changePercent: 0.08, volume: 2_000_000 })],
          losers: [instrument({ symbol: "300750.SZ", changePercent: -0.06 })],
        },
      },
    });
    expect(treemap.source).toBe("overview");
    expect(treemap.asOf).toBeNull();
    expect(treemap.groups.map((group) => group.key)).toEqual(["movers:gainers", "movers:losers"]);
    expect(treemap.groups[0]?.nodes[0]?.weight).toBe(2_000_000);
  });

  it("reports `none` when nothing is readable", () => {
    const treemap = buildFallbackTreemap({});
    expect(treemap).toEqual({ groups: [], source: "none", asOf: null, cached: true });
  });
});

describe("resolveTreemap", () => {
  it("prefers the live treemap payload over every fallback", () => {
    const response: MarketTreemapResponse = {
      status: "ok",
      data: {
        asOf: "2026-12-04T07:00:00.000Z",
        source: "biying",
        groups: [
          {
            sector: "Semiconductors",
            nodes: [
              { symbol: "688981.SH", name: "SMIC", price: 130, changePercent: 0.03, weight: 9_000 },
            ],
          },
        ],
      },
    };
    const treemap = resolveTreemap([response], {
      pools: { limit_up: poolOk([poolRow({ symbol: "600001.SH" })]) },
    });
    expect(treemap.source).toBe("api");
    expect(treemap.cached).toBe(false);
    expect(treemap.groups[0]?.label).toBe("Semiconductors");
    expect(treemap.groups[0]?.nodes[0]?.weight).toBe(9_000);
  });

  it("marks a cached live payload as cached", () => {
    const treemap = resolveTreemap(
      [
        {
          status: "ok",
          data: {
            asOf: "2026-12-04",
            source: "cached",
            groups: [
              {
                sector: "Banks",
                nodes: [
                  { symbol: "600036.SH", name: "CMB", price: 42, changePercent: 0.01, weight: 1 },
                ],
              },
            ],
          },
        },
      ],
      {},
    );
    expect(treemap.source).toBe("api");
    expect(treemap.cached).toBe(true);
  });

  it("ignores an empty live payload and uses the fallback", () => {
    const treemap = resolveTreemap(
      [{ status: "unavailable", note: "HTTP 404", notDeployed: true }],
      { pools: { limit_up: poolOk([poolRow({ symbol: "600001.SH" })]) } },
    );
    expect(treemap.source).toBe("pools");
  });
});

describe("sentiment histogram", () => {
  it("keeps unreadable pools as null counts, not zero", () => {
    const buckets = breadthBucketsFromPools({
      limit_up: poolOk([poolRow({ symbol: "a" }), poolRow({ symbol: "b" })]),
      broken: { status: "unavailable", note: "HTTP 502" },
    });
    expect(buckets.map((bucket) => bucket.count)).toEqual([2, null, null, null]);
  });

  it("prefers pools, then boards, then overview breadth", () => {
    expect(
      resolveBreadth({
        pools: { limit_up: poolOk([]) },
        boards: boards({ limitUp: [] }),
        breadth: { advancing: 1, declining: 2, unchanged: 3, advanceDeclineRatio: 0.5 },
      }).source,
    ).toBe("pools");
    expect(resolveBreadth({ boards: boards(), pools: {} }).source).toBe("boards");
    expect(
      resolveBreadth({
        breadth: { advancing: 121, declining: 160, unchanged: 10, advanceDeclineRatio: 0.75 },
      }).source,
    ).toBe("overview");
    expect(resolveBreadth({}).source).toBe("none");
    expect(
      breadthBucketsFromOverview({
        advancing: 121,
        declining: 160,
        unchanged: 10,
        advanceDeclineRatio: 0.75,
      }).map((bucket) => bucket.count),
    ).toEqual([121, 160, 10]);
  });

  it("scales bars by the largest bucket with a visible minimum", () => {
    expect(maxBreadthCount([])).toBe(0);
    expect(
      maxBreadthCount([{ key: "a", labelKey: "home.pools.limitUp", count: 3, tone: "rise" }]),
    ).toBe(3);
    expect(breadthBarRatio(3, 10)).toBeCloseTo(0.3, 6);
    expect(breadthBarRatio(1, 1000)).toBe(0.06);
    expect(breadthBarRatio(null, 10)).toBe(0);
    expect(breadthBarRatio(0, 10)).toBe(0);
    expect(breadthBarRatio(20, 10)).toBe(1);
  });
});

describe("freshness helpers", () => {
  it("shortens trading dates and ISO instants without shifting the day", () => {
    expect(shortDate("2026-12-04")).toBe("12-04");
    expect(shortDate("2026-12-04T15:00:06+08:00")).toBe("12-04");
    expect(shortDate("2026-12-04T23:30:00Z")).toBe("12-04");
    expect(shortDate(null)).toBeNull();
    expect(shortDate("not-a-date")).toBeNull();
  });

  it("classifies snapshot sources as cached", () => {
    expect(isCachedSource("pools")).toBe(true);
    expect(isCachedSource("boards")).toBe(true);
    expect(isCachedSource("overview")).toBe(true);
    expect(isCachedSource("api")).toBe(false);
    expect(isCachedSource("none")).toBe(false);
  });
});
