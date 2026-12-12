import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import {
  asRecord,
  expectArray,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * 龙虎榜的四个聚合视图（必盈 `/hilh/*`，licence 在路径末段）。
 *
 * 与 `cn.market.lhb_biying`（每日明细）互补：
 *
 * | endpoint | 上游 | 语义 |
 * | --- | --- | --- |
 * | `cn.market.lhb_stock_rank_biying` | `/hilh/ggsb/{n}/{licence}` | 个股近 n 日上榜统计 |
 * | `cn.market.lhb_branch_rank_biying` | `/hilh/yybsb/{n}/{licence}` | 营业部近 n 日上榜统计 |
 * | `cn.market.lhb_institution_biying` | `/hilh/jgxw/{n}/{licence}` | 机构席位近 n 日追踪 |
 * | `cn.market.lhb_institution_trades_biying` | `/hilh/xwmx/{licence}` | 机构席位近五个交易日成交明细 |
 *
 * 实测（2026-12-09）：156 / 240 / 82 / 107 行；金额单位是**万元**（文档与字段名
 * 一致：`totalb` 累积买入额、`totals` 累积卖出额、`netp` 净额、`be`/`se`/`ende`），
 * 归一化统一 ×10,000 换成元；`count`/`bcount`/`scount` 是次数（整数）。
 * `xb`/`xs` 是买入/卖出席位数；`top3` 是营业部买入前三的股票名（自由文本）。
 */

export const BIYING_LHB_STOCK_RANK_ENDPOINT_ID = "cn.market.lhb_stock_rank_biying";
export const BIYING_LHB_BRANCH_RANK_ENDPOINT_ID = "cn.market.lhb_branch_rank_biying";
export const BIYING_LHB_INSTITUTION_ENDPOINT_ID = "cn.market.lhb_institution_biying";
export const BIYING_LHB_INSTITUTION_TRADES_ENDPOINT_ID = "cn.market.lhb_institution_trades_biying";
export const BIYING_LHB_URL = `${BIYING_BASE_URL}/hilh`;

/** `n` is a rolling window in trading days; the vendor documents 5/10/30/60. */
const windowParams = z.object({
  window: z.coerce
    .number()
    .int()
    .refine((value) => [5, 10, 30, 60].includes(value), {
      message: "window must be one of 5, 10, 30, 60",
    }),
});

const WAN = 10_000;

const stockRankRow = z.object({
  symbol: z.string(),
  name: z.string(),
  count: z.number().int().nonnegative(),
  /** 累积买入额（元）。 */
  totalBuy: z.number().nonnegative(),
  /** 累积卖出额（元）。 */
  totalSell: z.number().nonnegative(),
  /** 净额（元，可负）。 */
  netAmount: z.number(),
  /** 买入/卖出席位数。 */
  buySeats: z.number().int().nonnegative(),
  sellSeats: z.number().int().nonnegative(),
  asOf: z.iso.date(),
});

const branchRankRow = z.object({
  branch: z.string(),
  count: z.number().int().nonnegative(),
  totalBuy: z.number().nonnegative(),
  buyCount: z.number().int().nonnegative(),
  totalSell: z.number().nonnegative(),
  sellCount: z.number().int().nonnegative(),
  /** 买入前三的股票名（自由文本，厂商不拆行）。 */
  topStocks: z.string().nullable(),
  asOf: z.iso.date(),
});

const institutionRow = z.object({
  symbol: z.string(),
  name: z.string(),
  /** 累积买入额（元）。 */
  buyAmount: z.number().nonnegative(),
  buyCount: z.number().int().nonnegative(),
  sellAmount: z.number().nonnegative(),
  sellCount: z.number().int().nonnegative(),
  netAmount: z.number(),
  asOf: z.iso.date(),
});

const institutionTradeRow = z.object({
  symbol: z.string(),
  name: z.string(),
  asOf: z.iso.date(),
  buyAmount: z.number().nonnegative(),
  sellAmount: z.number().nonnegative(),
  /** Vendor `type` (0/1/…), kept as a number; the docx does not define it. */
  type: z.number().int().nullable(),
});

function wan(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined ? undefined : parsed * WAN;
}

function intOrUndefined(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined || !Number.isInteger(parsed) ? undefined : parsed;
}

export function parseLhbStockRank(raw: unknown): { rows: z.infer<typeof stockRankRow>[] } {
  const items = expectArray(raw, `${BIYING_LHB_STOCK_RANK_ENDPOINT_ID} body`);
  const rows: z.infer<typeof stockRankRow>[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const symbol = toTrimmedString(record.dm);
    const name = toTrimmedString(record.mc);
    const totalBuy = wan(record.totalb);
    const totalSell = wan(record.totals);
    const netAmount = wan(record.netp);
    const count = intOrUndefined(record.count);
    const asOf = toTrimmedString(record.t);
    if (
      symbol === undefined ||
      name === undefined ||
      totalBuy === undefined ||
      totalSell === undefined ||
      netAmount === undefined ||
      count === undefined ||
      asOf === undefined
    ) {
      continue;
    }
    rows.push({
      symbol,
      name,
      count,
      totalBuy,
      totalSell,
      netAmount,
      buySeats: intOrUndefined(record.xb) ?? 0,
      sellSeats: intOrUndefined(record.xs) ?? 0,
      asOf,
    });
  }
  return { rows };
}

export function parseLhbBranchRank(raw: unknown): { rows: z.infer<typeof branchRankRow>[] } {
  const items = expectArray(raw, `${BIYING_LHB_BRANCH_RANK_ENDPOINT_ID} body`);
  const rows: z.infer<typeof branchRankRow>[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const branch = toTrimmedString(record.yybmc);
    const totalBuy = wan(record.totalb);
    const totalSell = wan(record.totals);
    const count = intOrUndefined(record.count);
    const asOf = toTrimmedString(record.t);
    if (
      branch === undefined ||
      totalBuy === undefined ||
      totalSell === undefined ||
      count === undefined ||
      asOf === undefined
    ) {
      continue;
    }
    rows.push({
      branch,
      count,
      totalBuy,
      buyCount: intOrUndefined(record.bcount) ?? 0,
      totalSell,
      sellCount: intOrUndefined(record.scount) ?? 0,
      topStocks: toTrimmedString(record.top3) ?? null,
      asOf,
    });
  }
  return { rows };
}

export function parseLhbInstitution(raw: unknown): { rows: z.infer<typeof institutionRow>[] } {
  const items = expectArray(raw, `${BIYING_LHB_INSTITUTION_ENDPOINT_ID} body`);
  const rows: z.infer<typeof institutionRow>[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const symbol = toTrimmedString(record.dm);
    const name = toTrimmedString(record.mc);
    const buyAmount = wan(record.be);
    const sellAmount = wan(record.se);
    const netAmount = wan(record.ende);
    const asOf = toTrimmedString(record.t);
    if (
      symbol === undefined ||
      name === undefined ||
      buyAmount === undefined ||
      sellAmount === undefined ||
      netAmount === undefined ||
      asOf === undefined
    ) {
      continue;
    }
    rows.push({
      symbol,
      name,
      buyAmount,
      buyCount: intOrUndefined(record.bcount) ?? 0,
      sellAmount,
      sellCount: intOrUndefined(record.scount) ?? 0,
      netAmount,
      asOf,
    });
  }
  return { rows };
}

export function parseLhbInstitutionTrades(raw: unknown): {
  rows: z.infer<typeof institutionTradeRow>[];
} {
  const items = expectArray(raw, `${BIYING_LHB_INSTITUTION_TRADES_ENDPOINT_ID} body`);
  const rows: z.infer<typeof institutionTradeRow>[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const symbol = toTrimmedString(record.dm);
    const name = toTrimmedString(record.mc);
    const asOf = toTrimmedString(record.t);
    const buyAmount = wan(record.buy);
    const sellAmount = wan(record.sell);
    if (
      symbol === undefined ||
      name === undefined ||
      asOf === undefined ||
      buyAmount === undefined ||
      sellAmount === undefined
    ) {
      continue;
    }
    rows.push({
      symbol,
      name,
      asOf,
      buyAmount,
      sellAmount,
      type: intOrUndefined(record.type) ?? null,
    });
  }
  return { rows };
}

function buildRequestUrl(path: string, suffix: string, key: string): string {
  return `${BIYING_LHB_URL}/${path}/${suffix}${suffix.endsWith("/") ? "" : "/"}${key}`;
}

export function createBiyingLhbRankEndpoints(
  options: BiyingCredentialOptions = {},
): EndpointDefinition[] {
  const resolveKey = createBiyingKeyResolver(options);

  return [
    defineEndpoint({
      id: BIYING_LHB_STOCK_RANK_ENDPOINT_ID,
      title: "龙虎榜个股上榜统计（必盈数据 ggsb）",
      category: "market",
      provider: "biying",
      sourceUrl: `${BIYING_LHB_URL}/ggsb`,
      params: windowParams,
      sampleParams: { window: 5 },
      response: z.object({ rows: z.array(stockRankRow) }),
      rateLimitClass: "vendor",
      cacheTtlSec: 900,
      authRequired: true,
      tier: "probation",
      capability: "market.lhb.stock.cn",
      vendor: "biying",
      notes:
        "GET /hilh/ggsb/{n}/{licence}，n∈{5,10,30,60}。行 {dm,mc,count,totalb,totals,netp,xb,xs,t}：金额字段是万元（×10,000→元）" +
        "（netp 可为负），count 为上榜次数，xb/xs 为买入/卖出席位数。",
      buildRequest: (values) => ({
        url: buildRequestUrl(
          "ggsb",
          String(values.window),
          requireBiyingKey(resolveKey, BIYING_LHB_STOCK_RANK_ENDPOINT_ID),
        ),
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseLhbStockRank,
    }),
    defineEndpoint({
      id: BIYING_LHB_BRANCH_RANK_ENDPOINT_ID,
      title: "龙虎榜营业部上榜统计（必盈数据 yybsb）",
      category: "market",
      provider: "biying",
      sourceUrl: `${BIYING_LHB_URL}/yybsb`,
      params: windowParams,
      sampleParams: { window: 5 },
      response: z.object({ rows: z.array(branchRankRow) }),
      rateLimitClass: "vendor",
      cacheTtlSec: 900,
      authRequired: true,
      tier: "probation",
      capability: "market.lhb.branch.cn",
      vendor: "biying",
      notes:
        "GET /hilh/yybsb/{n}/{licence}。行 {yybmc,count,totalb,bcount,totals,scount,top3,t}：金额万元→元；top3 是买入前三股票名（自由文本，不拆行）。",
      buildRequest: (values) => ({
        url: buildRequestUrl(
          "yybsb",
          String(values.window),
          requireBiyingKey(resolveKey, BIYING_LHB_BRANCH_RANK_ENDPOINT_ID),
        ),
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseLhbBranchRank,
    }),
    defineEndpoint({
      id: BIYING_LHB_INSTITUTION_ENDPOINT_ID,
      title: "龙虎榜机构席位追踪（必盈数据 jgxw）",
      category: "market",
      provider: "biying",
      sourceUrl: `${BIYING_LHB_URL}/jgxw`,
      params: windowParams,
      sampleParams: { window: 5 },
      response: z.object({ rows: z.array(institutionRow) }),
      rateLimitClass: "vendor",
      cacheTtlSec: 900,
      authRequired: true,
      tier: "probation",
      capability: "market.lhb.institution.cn",
      vendor: "biying",
      notes:
        "GET /hilh/jgxw/{n}/{licence}。行 {dm,mc,be,bcount,se,scount,ende,t}：be/se/ende 万元→元（ende 可负）。",
      buildRequest: (values) => ({
        url: buildRequestUrl(
          "jgxw",
          String(values.window),
          requireBiyingKey(resolveKey, BIYING_LHB_INSTITUTION_ENDPOINT_ID),
        ),
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseLhbInstitution,
    }),
    defineEndpoint({
      id: BIYING_LHB_INSTITUTION_TRADES_ENDPOINT_ID,
      title: "机构席位成交明细（必盈数据 xwmx，近五个交易日）",
      category: "market",
      provider: "biying",
      sourceUrl: `${BIYING_LHB_URL}/xwmx`,
      params: z.object({}),
      sampleParams: {},
      response: z.object({ rows: z.array(institutionTradeRow) }),
      rateLimitClass: "vendor",
      cacheTtlSec: 900,
      authRequired: true,
      tier: "probation",
      capability: "market.lhb.trades.cn",
      vendor: "biying",
      notes:
        "GET /hilh/xwmx/{licence}（近五个交易日）。行 {dm,mc,t,buy,sell,type}：buy/sell 万元→元；type 为厂商数值，docx 未定义语义，原样保留不解释。",
      buildRequest: () => ({
        url: `https://api.biyingapi.com/hilh/xwmx/${requireBiyingKey(
          resolveKey,
          BIYING_LHB_INSTITUTION_TRADES_ENDPOINT_ID,
        )}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseLhbInstitutionTrades,
    }),
  ];
}

/** Built-in instances, configured from the process environment at request time. */
export const biyingLhbRankEndpoints: EndpointDefinition[] = createBiyingLhbRankEndpoints();
