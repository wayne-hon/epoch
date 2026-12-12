import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  expectArray,
  expectRecord,
  fromVendorSymbol,
  toExchangeSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * A-share universe from Sina's `Market_Center.getHQNodeData` quote table — the
 * working fallback for `cn.equity.universe` while Eastmoney's push2 WAF keeps
 * resetting this egress IP.
 *
 * Upstream: a bare JSON array (not wrapped in `{data: ...}`), one record per
 * stock, with `symbol` already exchange-prefixed (`sh600519`/`sz000001`/
 * `bj920000`), `code`, `name`, `trade` (latest price, a *string*, `"-"` when
 * suspended) and `changepercent` (already a percentage number). Requires a
 * `Referer`; the response is declared `gbk` but the body is pure ASCII JSON
 * (unicode escaped), so `response.json()` is correct.
 *
 * The vendor does not return a total count for this table, so `total` stays
 * absent and callers page until an empty array comes back.
 */

const SINA_NODE_URL =
  "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData";
const SINA_REFERER = "https://finance.sina.com.cn/";

const params = z.object({
  page: z.coerce.number().int().min(1).max(200).default(1),
  /** Vendor-capped at 100 rows per request. */
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
});

const symbolRow = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  /** Latest price; null when the vendor prints "-" (suspended / no trade). */
  price: z.number().nonnegative().nullable(),
  /** Percentage change, e.g. `0.296` means +0.296%; null when unavailable. */
  changePct: z.number().nullable(),
});

const response = z.object({
  /** Not published by this endpoint; kept optional for callers that page. */
  total: z.number().int().nonnegative().optional(),
  symbols: z.array(symbolRow),
});

export const equityUniverseSinaEndpoint = defineEndpoint({
  id: "cn.equity.universe_sina",
  title: "A 股列表（新浪行情快照，分页）",
  category: "equity",
  provider: "sina",
  sourceUrl: SINA_NODE_URL,
  params,
  sampleParams: { page: 1, pageSize: 20 },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 30,
  authRequired: false,
  tier: "certified",
  notes:
    '新浪 hs_a 行情快照（最新价/涨跌幅，非历史日线），需 Referer；单请求 num<=100，全市场约 5400 只需按 page 翻页（sina 按 symbol 升序），翻到空数组即结束。symbol 由上游 sh/sz/bj 前缀加交易所后缀（sh→.SH、sz→.SZ、bj→.BJ）；price 为最新价（字符串转数值，停牌/无成交 trade="-" → null），changePct 为当日涨跌幅百分数（上游 changepercent，1.23 表示 +1.23%）。与东财 clist 差异：无 total、无总市值字段（上游 mktcap/nmc 单位为万元，未纳入归一化）、价格精度来自行情快照。2026-12-03 实测 page1/2 各 100 行为 ok（~165-365ms），page=999 返回 []。',
  buildRequest: (values) => {
    const page = Number(values.page);
    const pageSize = Number(values.pageSize);
    const query = new URLSearchParams({
      page: String(page),
      num: String(pageSize),
      sort: "symbol",
      asc: "1",
      node: "hs_a",
    });
    return {
      url: `${SINA_NODE_URL}?${query.toString()}`,
      headers: upstreamHeaders(SINA_REFERER),
    };
  },
  parse: (raw) => {
    // The vendor answers `null` (and `[]` past the last page) rather than an
    // error when there is nothing to return.
    if (raw === null || raw === undefined) return { symbols: [] };
    const rows = expectArray(raw, "sina getHQNodeData");

    const symbols = rows.map((row, index) => {
      const record = expectRecord(row, `sina getHQNodeData row ${index}`);
      const code = toTrimmedString(record.code);
      const name = toTrimmedString(record.name);
      if (!code) throw new Error(`sina getHQNodeData row ${index} is missing code`);
      if (!name) throw new Error(`sina getHQNodeData row ${index} (${code}) is missing name`);
      return {
        // Prefer the vendor's own exchange prefix; fall back to the code's prefix
        // ranges only if the vendor ever stops sending `sh`/`sz`/`bj`.
        symbol: fromVendorSymbol(record.symbol) ?? toExchangeSymbol(code),
        name,
        price: toFiniteNumber(record.trade) ?? null,
        changePct: toFiniteNumber(record.changepercent) ?? null,
      };
    });

    return { symbols };
  },
});
