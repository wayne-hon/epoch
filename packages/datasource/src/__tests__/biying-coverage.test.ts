import { describe, expect, it } from "vitest";
import { resolveCapabilityChain } from "../capabilities";
import { parseBiyingStopprice } from "../endpoints/equity.stopprice-biying";
import { parseBiyingTicks } from "../endpoints/equity.ticks-biying";
import { parseBiyingLhb } from "../endpoints/market.lhb-biying";
import { parseLhbInstitution, parseLhbStockRank } from "../endpoints/market.lhb-rank-biying";
import { parseBiyingNewListings } from "../endpoints/market.new-listings-biying";
import { parseBiyingTips } from "../endpoints/market.tips-biying";
import { EndpointRegistry } from "../registry";
import { BY_API_KEY_ENV, type VendorEnv } from "../vendors";
import { dailyEndpoint } from "./helpers";

/**
 * 必盈「补齐覆盖 + 默认优先」的两条约束：
 *
 * 1. 三个新端点的归一化口径（逐笔含竞价、涨跌停价、龙虎榜单位换算）；
 * 2. 链路排序：必盈（唯一付费源，产品默认优先）在前，但**不重排其它免费源**
 *    —— 只提升必盈这一档，其余 vendor 保持声明的 fallback 顺序。
 */

const TICKS_FIXTURE = [
  { d: "2026-12-08", t: "09:15:01", v: 33500, p: 12.58, ts: 0 },
  { d: "2026-12-08", t: "09:24:58", v: 1152600, p: 12.55, ts: 0 },
  { d: "2026-12-08", t: "09:25:01", v: 1152600, p: 12.57, ts: 2 },
  { d: "2026-12-08", t: "10:00:00", v: 5000, p: 12.6, ts: 1 },
  { d: "2026-12-08", t: "10:00:01", v: 3000, p: 12.59, ts: 2 },
  { d: "2026-12-08", t: "14:57:01", v: 40000, p: 12.58, ts: 2 },
  { d: "2026-12-08", t: "15:00:01", v: 1815200, p: 12.54, ts: 2 },
  { d: "2026-12-08", t: "15:29:27", v: 100, p: 12.54, ts: 2 },
];

describe("biying ticks parser", () => {
  it("splits continuous prints, the two auction results and after-hours rows", () => {
    const parsed = parseBiyingTicks(TICKS_FIXTURE);
    expect(parsed.date).toBe("2026-12-08");
    // 09:25 是撮合价而不是逐笔；after-hours 只计数。
    expect(parsed.rows.map((row) => row.time)).toEqual(["10:00:00", "10:00:01", "14:57:01"]);
    expect(parsed.rows[0]).toMatchObject({ side: "buy", volume: 5000 });
    expect(parsed.rows[1]).toMatchObject({ side: "sell", volume: 3000 });
    // Opening auction: matched price at 09:25:01, volume = last cumulative value.
    // The 09:25 matched print (ts=2) is the authoritative opening-auction result.
    expect(parsed.auction.open).toEqual({ time: "09:25:01", price: 12.57, volume: 1_152_600 });
    // The indicative sequence (ts=0 only) feeds the chart's opening segment.
    expect(parsed.auction.openCurve).toEqual([
      { time: "09:15:01", price: 12.58, volume: 33_500 },
      { time: "09:24:58", price: 12.55, volume: 1_152_600 },
    ]);
    // Closing auction: the 15:00 print.
    expect(parsed.auction.close).toEqual({ time: "15:00:01", price: 12.54, volume: 1_815_200 });
    expect(parsed.afterHours).toBe(1);
  });

  it("fails instead of returning an empty payload when nothing is usable", () => {
    expect(() => parseBiyingTicks([{ d: "2026-12-08" }])).toThrow(/no usable ticks/);
  });
});

describe("biying stopprice parser", () => {
  it("normalises order and drops the no-limit rows", () => {
    const parsed = parseBiyingStopprice([
      { h: 13.93, l: 11.39, t: "2026-12-08" },
      { h: 0, l: 0, t: "2026-12-05" },
      { h: 13.67, l: 11.19, t: "2026-12-01" },
    ]);
    expect(parsed.rows).toEqual([
      { date: "2026-12-01", limitUp: 13.67, limitDown: 11.19 },
      { date: "2026-12-08", limitUp: 13.93, limitDown: 11.39 },
    ]);
  });
});

describe("biying lhb parser", () => {
  it("converts vendor units (万股/万元/%%) into shares/yuan/ratio", () => {
    const parsed = parseBiyingLhb({
      t: "2026-12-08",
      zpl7: [{ dm: "000158", mc: "常山北明", c: 24.19, val: 10, v: 80423.04, e: 1853361.97 }],
      wxz: [],
    });
    expect(parsed.asOf).toBe("2026-12-08");
    const zpl7 = parsed.categories.find((category) => category.key === "zpl7");
    expect(zpl7?.rows[0]).toMatchObject({
      symbol: "000158",
      close: 24.19,
      changePercent: 0.1,
      volume: 804_230_400,
    });
    expect(parsed.categories.find((category) => category.key === "wxz")?.rows).toEqual([]);
  });
});

describe("preferred vendor ordering", () => {
  const env: VendorEnv = { [BY_API_KEY_ENV]: "fixture-key" };

  it("leads with the paid vendor even when its tier is only probation", () => {
    const registry = new EndpointRegistry([
      dailyEndpoint({ id: "cn.equity.daily_tx", vendor: "tencent", tier: "certified" }),
      dailyEndpoint({
        id: "cn.equity.daily_biying",
        vendor: "biying",
        tier: "probation",
        capability: "equity.daily.cn",
      }),
    ]);
    const chain = resolveCapabilityChain("equity.daily.cn", { registry, env });
    // Product default: the paid source leads even when its tier is probation.
    expect(chain.primary).toBe("cn.equity.daily_biying");
  });

  it("keeps the declared order among non-preferred vendors", () => {
    const registry = new EndpointRegistry([
      dailyEndpoint({ id: "cn.equity.daily_tx", vendor: "tencent", tier: "certified" }),
      dailyEndpoint({ id: "cn.equity.kline_sina", vendor: "sina", tier: "certified" }),
    ]);
    const chain = resolveCapabilityChain("equity.daily.cn", { registry, env });
    expect(chain.endpoints.slice(0, 2)).toEqual(["cn.equity.daily_tx", "cn.equity.kline_sina"]);
  });
});

describe("biying lhb aggregates", () => {
  it("converts the 万元 amounts of the stock ranking", () => {
    const parsed = parseLhbStockRank([
      {
        dm: "600410",
        mc: "华胜天成",
        count: 5,
        totalb: 644_847.01,
        totals: 592_535.78,
        netp: 52_311.23,
        xb: 13,
        xs: 14,
        t: "2026-12-09",
      },
    ]);
    const row = parsed.rows[0];
    expect(row).toMatchObject({
      symbol: "600410",
      count: 5,
      buySeats: 13,
      sellSeats: 14,
      asOf: "2026-12-09",
    });
    // 万元 → 元 involves a ×10,000 float multiply: assert with tolerance.
    expect(row?.totalBuy).toBeCloseTo(6_448_470_100, 0);
    expect(row?.totalSell).toBeCloseTo(5_925_357_800, 0);
    expect(row?.netAmount).toBeCloseTo(523_112_300, 0);
  });

  it("keeps a negative institutional net amount negative", () => {
    const parsed = parseLhbInstitution([
      {
        dm: "600895",
        mc: "张江高科",
        be: 0,
        bcount: 0,
        se: 27_790.2,
        scount: 1,
        ende: -12_000,
        t: "2026-12-09",
      },
    ]);
    expect(parsed.rows[0]?.buyAmount).toBe(0);
    expect(parsed.rows[0]?.netAmount).toBeCloseTo(-120_000_000, 0);
  });
});

describe("biying trading tips", () => {
  it("keeps the vendor category keys and raw sentences", () => {
    const parsed = parseBiyingTips({
      t: "2026-12-09",
      gddh: ["(688825) 长鑫科技：召开2026年度第3次临时股东大会"],
      tp: [],
    });
    expect(parsed.asOf).toBe("2026-12-09");
    expect(parsed.categories.map((category) => category.key).sort()).toEqual(["gddh", "tp"]);
    expect(parsed.categories.find((category) => category.key === "gddh")?.items).toHaveLength(1);
  });
});

describe("biying new listings", () => {
  const rows = [
    {
      zqdm: "688815",
      zqjc: "羲禾科技",
      sgdm: "787815",
      fxsl: 32_547_420,
      swfxsl: 7_811_000,
      sgsx: 7_500,
      dgsz: 75_000,
      sgrq: "2026-12-16",
      fxjg: null,
      zqgbrq: "2026-12-18",
      zqjkrq: "2026-12-18",
      ssrq: null,
      syl: null,
      hysyl: 62.04,
      zyyw: "集成电路设计",
    },
    {
      zqdm: "002334",
      zqjc: "英威腾",
      sgdm: "002334",
      fxsl: 16_000_000,
      swfxsl: 12_800_000,
      sgsx: 10_000,
      dgsz: 100_000,
      sgrq: "2010-01-01",
      zqgbrq: null,
      zqjkrq: null,
      ssrq: "2010-01-13",
      syl: null,
      hysyl: null,
      zyyw: null,
    },
  ];

  it("trims the 4k-row payload to the requested window and normalises units", () => {
    const parsed = parseBiyingNewListings(rows, {
      from: "2026-12-01",
      to: "2026-12-31",
      limit: 10,
    });
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      code: "688815",
      issueShares: 32_547_420,
      onlineIssueShares: 7_811_000,
      subscribeLimit: 7_500,
      issuePrice: null,
      industryPe: 62.04,
      business: "集成电路设计",
    });
  });

  it("rejects a window the vendor cannot honour", () => {
    expect(() =>
      parseBiyingNewListings(rows, { from: "2026-01-01", to: "2026-12-31", limit: 10 }),
    ).toThrow(/window must be between/);
  });
});
