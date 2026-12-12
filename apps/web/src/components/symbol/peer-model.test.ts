import { describe, expect, it } from "vitest";
import type { MarketMapGroup } from "@/lib/queries";
import { findIndustryPosition, groupLeader } from "./peer-model";

const groups: MarketMapGroup[] = [
  {
    industry: "食品饮料",
    changePercent: 0.01,
    nodes: [
      {
        symbol: "600519.SH",
        name: "贵州茅台",
        price: 1513,
        changePercent: 0.0189,
        amount: 1,
        marketCap: 1_900_000_000_000,
        floatMarketCap: 1,
      },
      {
        symbol: "000858.SZ",
        name: "五粮液",
        price: 150,
        changePercent: -0.01,
        amount: 1,
        marketCap: 500_000_000_000,
        floatMarketCap: 1,
      },
      {
        symbol: "603288.SH",
        name: "海天味业",
        price: 40,
        changePercent: 0.005,
        amount: 1,
        marketCap: 200_000_000_000,
        floatMarketCap: 1,
      },
    ],
  },
  {
    industry: "银行",
    changePercent: 0.02,
    nodes: [
      {
        symbol: "601398.SH",
        name: "工商银行",
        price: 9,
        changePercent: 0.0088,
        amount: 1,
        marketCap: 3_200_000_000_000,
        floatMarketCap: 1,
      },
    ],
  },
];

describe("findIndustryPosition", () => {
  it("ranks the symbol by market cap inside its industry", () => {
    const position = findIndustryPosition({ groups }, "603288.SH");
    expect(position).toMatchObject({ industry: "食品饮料", rank: 3, total: 3 });
    expect(position?.leader?.symbol).toBe("600519.SH");
    expect(position?.marketCap).toBe(200_000_000_000);
  });

  it("reports the symbol itself as leader when it is the largest", () => {
    const position = findIndustryPosition({ groups }, "600519.SH");
    expect(position?.rank).toBe(1);
    expect(position?.leader?.name).toBe("贵州茅台");
  });

  it("returns null outside the painted universe", () => {
    const position = findIndustryPosition({ groups }, "300999.SZ");
    expect(position).toBeNull();
  });

  it("sorts nodes without a market cap after those with one", () => {
    const mixed: MarketMapGroup[] = [
      {
        industry: "其他",
        changePercent: 0,
        nodes: [
          {
            symbol: "A.SH",
            name: "A",
            price: null,
            changePercent: 0,
            amount: null,
            marketCap: null,
            floatMarketCap: null,
          },
          {
            symbol: "B.SH",
            name: "B",
            price: 1,
            changePercent: 0,
            amount: 1,
            marketCap: 10,
            floatMarketCap: 1,
          },
        ],
      },
    ];
    expect(findIndustryPosition({ groups: mixed }, "A.SH")?.rank).toBe(2);
  });
});

describe("groupLeader", () => {
  it("returns the largest stock of the group", () => {
    expect(groupLeader(groups[1] as MarketMapGroup)).toMatchObject({
      symbol: "601398.SH",
      name: "工商银行",
    });
  });
});
