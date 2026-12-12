import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  expectArray,
  expectRecord,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * 沪深港通成交历史 from Eastmoney's data centre (`RPT_MUTUAL_DEAL_HISTORY`).
 *
 * This is the *non-push2* Eastmoney host: it is not behind the quote-server WAF
 * that blocks `push2.eastmoney.com` / `push2his.eastmoney.com`, so it is probed
 * and tiered independently of the blocked quote endpoints.
 *
 * One row per (trading day, `MUTUAL_TYPE`). The six type codes are the vendor's
 * stable contract:
 *
 * | code | meaning     | market        | netBuy disclosed |
 * | ---- | ----------- | ------------- | ---------------- |
 * | 001  | 沪股通      | northbound    | no (since 2024)  |
 * | 003  | 深股通      | northbound    | no (since 2024)  |
 * | 005  | 北向资金    | northbound    | no (since 2024)  |
 * | 002  | 港股通(沪)  | southbound    | yes              |
 * | 004  | 港股通(深)  | southbound    | yes              |
 * | 006  | 南向资金    | southbound    | yes              |
 *
 * Cross-check that pins the mapping and the unit (all amount fields are in
 * 百万元): `DEAL_AMT(001) + DEAL_AMT(003) === DEAL_AMT(005)` and
 * `DEAL_AMT(002) + DEAL_AMT(004) === DEAL_AMT(006)` hold on every sampled day;
 * `DEAL_AMT / DEAL_NUM` is ≈2 万元 per trade, which is only plausible if the
 * amount unit is 百万元 (万元 would imply ≈190 元 per trade). Because the
 * mainland exchanges stopped disclosing daily northbound net buy / buy / sell
 * amounts in August 2024, those three fields are `null` for 001/003/005; only
 * southbound still carries them. Northbound turnover (`dealAmount`, `dealCount`)
 * and the southbound flows remain usable.
 *
 * The vendor's own sort is `TRADE_DATE DESC` only, so rows of one date are
 * returned in type order 001/005/003/002/006/004 (measured), not sorted by type.
 */

const DATACENTER_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const REPORT_NAME = "RPT_MUTUAL_DEAL_HISTORY";
const EASTMONEY_REFERER = "https://data.eastmoney.com/";
const MAX_PAGE_SIZE = 100;

/** Vendor `MUTUAL_TYPE` → human label; unknown codes fail loudly as decode_error. */
const MUTUAL_TYPE_NAMES = {
  "001": "沪股通",
  "002": "港股通(沪)",
  "003": "深股通",
  "004": "港股通(深)",
  "005": "北向资金",
  "006": "南向资金",
} as const;

const MUTUAL_TYPES = ["001", "002", "003", "004", "005", "006"] as const;

const params = z.object({
  /** Rows per page (vendor `pageSize`); one trading day has six rows. */
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
  /** 1-based page number (vendor `pageNumber`). */
  page: z.coerce.number().int().min(1).default(1),
  /** Restrict to one flow direction/aggregate (e.g. `005` = 北向资金). */
  mutualType: z.enum(MUTUAL_TYPES).optional(),
});

const row = z.object({
  date: z.iso.date(),
  mutualType: z.enum(MUTUAL_TYPES),
  mutualTypeName: z.string().min(1),
  /** 当日成交净买额 (百万元); `null` for northbound since 2024-08. */
  netBuy: z.number().nullable(),
  /** 买入成交额 (百万元); southbound only. */
  buyAmount: z.number().nonnegative().nullable(),
  /** 卖出成交额 (百万元); southbound only. */
  sellAmount: z.number().nonnegative().nullable(),
  /** 当日成交额 (百万元); the only amount northbound still discloses. */
  dealAmount: z.number().nonnegative().nullable(),
  /** 成交笔数. */
  dealCount: z.number().nonnegative().nullable(),
  /** 历史累计净买额 (百万元); `null` for northbound. */
  accumNetBuy: z.number().nullable(),
  /** 领涨股代码，已是 `600378.SH` / `02617.HK` 形态。 */
  leadStockSymbol: z.string().nullable(),
  leadStockName: z.string().nullable(),
  /** 领涨股涨跌幅 (百分数, `9.99` = +9.99%). */
  leadStockChangePct: z.number().nullable(),
  /** Vendor quota note, e.g. `额度充足`. */
  quotaText: z.string().nullable(),
});

const response = z.object({
  rows: z.array(row),
});

/** `TRADE_DATE` is `"2026-12-03 00:00:00"`; only the date is meaningful here. */
function tradeDate(value: unknown): string {
  const text = toTrimmedString(value);
  const date = text?.slice(0, 10);
  if (!date || !z.iso.date().safeParse(date).success) {
    throw new Error(`eastmoney hsgt row has an unusable TRADE_DATE: ${String(value)}`);
  }
  return date;
}

export const hsgtDealEndpoint = defineEndpoint({
  id: "cn.market.hsgt_deal",
  title: "沪深港通成交历史（东财数据中心，含北向/南向）",
  category: "market",
  provider: "eastmoney",
  sourceUrl: `${DATACENTER_URL}?reportName=${REPORT_NAME}`,
  params,
  sampleParams: { pageSize: 5 },
  response,
  // datacenter-web is a different host from the banned push2 quote servers.
  rateLimitClass: "none",
  cacheTtlSec: 300,
  authRequired: false,
  tier: "certified",
  notes:
    "东财数据中心 RPT_MUTUAL_DEAL_HISTORY（datacenter-web，非 push2，不受报价服务器 WAF 影响）。每个交易日 6 行，按 MUTUAL_TYPE 区分：001 沪股通 / 003 深股通 / 005 北向资金（=001+003）、002 港股通(沪) / 004 港股通(深) / 006 南向资金（=002+004），可用 mutualType 参数只取一类（如 005=北向）。金额单位**百万元**（北向为人民币、南向为港元；由成交额可加性与 DEAL_AMT/DEAL_NUM≈2 万元/笔交叉验证），时间字段 TRADE_DATE 为北京时间日线（仅日期部分）。**北向自 2024-08 起不再披露每日净买入/买入额/卖出额**，故 netBuy/buyAmount/sellAmount/accumNetBuy 对 001/003/005 恒为 null，只剩成交额 dealAmount 与笔数 dealCount；南向仍有净买与买卖额。无数据时 result 为 null（返回 rows: []），不伪造日期。2026-12-03 实测：6 行、成交额 001+003=005=2,088.29 亿、002+004=006=713.43 亿；页面按 TRADE_DATE 降序、同日按 001/005/003/002/006/004 顺序。",
  buildRequest: (values) => {
    const query = new URLSearchParams({
      reportName: REPORT_NAME,
      columns: "ALL",
      pageNumber: String(values.page),
      pageSize: String(values.pageSize),
      sortColumns: "TRADE_DATE",
      sortTypes: "-1",
    });
    if (values.mutualType !== undefined) {
      query.set("filter", `(MUTUAL_TYPE="${values.mutualType}")`);
    }
    return {
      url: `${DATACENTER_URL}?${query.toString()}`,
      headers: upstreamHeaders(EASTMONEY_REFERER),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "eastmoney hsgt response");
    // No rows for a future/unsupported window: the vendor answers `result: null`
    // instead of an object with an empty `data` array.
    if (root.result === null || root.result === undefined) return { rows: [] };
    const result = expectRecord(root.result, "eastmoney hsgt .result");
    if (result.data === null || result.data === undefined) return { rows: [] };
    const rows = expectArray(result.data, "eastmoney hsgt .result.data").map((entry, index) => {
      const record = expectRecord(entry, `eastmoney hsgt row ${index}`);
      const mutualType = toTrimmedString(record.MUTUAL_TYPE);
      if (!mutualType || !(mutualType in MUTUAL_TYPE_NAMES)) {
        throw new Error(`eastmoney hsgt row ${index} has an unknown MUTUAL_TYPE ${mutualType}`);
      }
      const code = mutualType as keyof typeof MUTUAL_TYPE_NAMES;
      return {
        date: tradeDate(record.TRADE_DATE),
        mutualType: code,
        mutualTypeName: MUTUAL_TYPE_NAMES[code],
        netBuy: toFiniteNumber(record.NET_DEAL_AMT) ?? null,
        buyAmount: toFiniteNumber(record.BUY_AMT) ?? null,
        sellAmount: toFiniteNumber(record.SELL_AMT) ?? null,
        dealAmount: toFiniteNumber(record.DEAL_AMT) ?? null,
        dealCount: toFiniteNumber(record.DEAL_NUM) ?? null,
        accumNetBuy: toFiniteNumber(record.ACCUM_DEAL_AMT) ?? null,
        leadStockSymbol: toTrimmedString(record.LEAD_STOCKS_CODE) ?? null,
        leadStockName: toTrimmedString(record.LEAD_STOCKS_NAME) ?? null,
        leadStockChangePct: toFiniteNumber(record.LS_CHANGE_RATE) ?? null,
        quotaText: toTrimmedString(record.QUOTA_BALANCE_TEXT) ?? null,
      };
    });
    return { rows };
  },
});
