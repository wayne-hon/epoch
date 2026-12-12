import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  expectArray,
  expectRecord,
  parseJsonp,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * 上海证券交易所融资融券交易明细 (`queryMargin.do`, `tabType=mxtype`).
 *
 * One row per margin-target security per trading day (≈2,000 rows/day), with
 * the exchange's raw units: amounts in 元, volumes in 股/份. The SSE does not
 * publish 融券余额 (`rqylje` is `null` on every row, measured), so the
 * normalised payload carries `shortBalanceVolume` (融券余量) but no
 * `shortBalance`; callers that need 融券余额 must take it from another source.
 *
 * Two request details are not optional:
 * - `detailsDate` must be **compact** `YYYYMMDD`. A dashed `YYYY-MM-DD` is
 *   accepted with HTTP 200 but silently matches nothing (measured: 539-byte
 *   empty payload for 2026-12-03 vs 852KB / 1,993 rows for `20260803`).
 * - `pageHelp.pageSize` is capped at 2,000 rows upstream. A day can exceed that
 *   (2026-12-02: total = 2,020), so one request is not always the whole day;
 *   `total`/`page`/`pageCount` are echoed in the payload so a caller can finish
 *   the sweep.
 *
 * Publication is T+1: on 2026-12-04 00:18 Asia/Shanghai the latest available
 * date was 2026-12-02 while 2026-12-03 answered with an empty `data` array.
 * A non-trading day is therefore not an error — it is `rows: []` with the
 * requested date echoed back in `detailsDate`.
 */

const SSE_URL = "https://query.sse.com.cn/marketdata/tradedata/queryMargin.do";
const SSE_REFERER = "https://www.sse.com.cn/";
/** Upstream caps one page at 2,000 rows. */
export const SSE_MARGIN_MAX_PAGE_SIZE = 2_000;

const params = z.object({
  /** Trading day (`YYYY-MM-DD`); defaults to the previous Shanghai calendar day. */
  date: z.iso.date().optional(),
  /** Rows per request (1..2000); the whole day is 2,000+ rows. */
  pageSize: z.coerce.number().int().min(1).max(SSE_MARGIN_MAX_PAGE_SIZE).default(20),
  /** 1-based page number. */
  page: z.coerce.number().int().min(1).default(1),
});

const row = z.object({
  /** `600519.SH`: SSE margin targets are SSE-listed stocks/ETFs/funds. */
  symbol: z.string().regex(/^\d{6}\.SH$/),
  name: z.string().min(1),
  /** 融资余额 (元). */
  financingBalance: z.number().nonnegative().nullable(),
  /** 融资买入额 (元). */
  financingBuy: z.number().nonnegative().nullable(),
  /** 融资偿还额 (元). */
  financingRepay: z.number().nonnegative().nullable(),
  /** 融券余量 (股/份). */
  shortBalanceVolume: z.number().nonnegative().nullable(),
  /** 融券卖出量 (股/份). */
  shortSellVolume: z.number().nonnegative().nullable(),
  /** 融券偿还量 (股/份). */
  shortRepayVolume: z.number().nonnegative().nullable(),
});

const response = z.object({
  date: z.iso.date(),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageCount: z.number().int().nonnegative(),
  rows: z.array(row),
});

/** Previous calendar day in Asia/Shanghai — the latest day whose T+1 detail can exist. */
export function defaultSseMarginDate(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1_000 - 24 * 60 * 60 * 1_000);
  return shifted.toISOString().slice(0, 10);
}

/** `20261202` → `2026-12-02`; throws when the vendor echo is not a valid date. */
function isoFromCompact(value: unknown): string {
  const compact = toTrimmedString(value);
  const match = compact ? /^(\d{4})(\d{2})(\d{2})$/.exec(compact) : null;
  const iso = match ? `${match[1]}-${match[2]}-${match[3]}` : undefined;
  if (!iso || !z.iso.date().safeParse(iso).success) {
    throw new Error(`sse margin payload has an unusable detailsDate: ${String(value)}`);
  }
  return iso;
}

export const marginSseEndpoint = defineEndpoint({
  id: "cn.margin.sse",
  title: "上交所融资融券交易明细（按日）",
  category: "market",
  provider: "sse",
  sourceUrl: SSE_URL,
  params,
  // A fixed published trading day: the value never changes, so probes are comparable.
  sampleParams: { date: "2026-12-02", pageSize: 20 },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 600,
  authRequired: false,
  tier: "certified",
  notes:
    "上交所 queryMargin.do?tabType=mxtype「融资融券交易明细」，需 Referer；JSONP 包裹，逐标的证券一行（≈2000 行/交易日）。**detailsDate 必须是紧凑 YYYYMMDD**：传 YYYY-MM-DD 时上游照样 200 但静默返回空 data（实测 2026-12-03 空 vs 20260803=1,993 行/852KB）。单位是交易所原始口径：rzye 融资余额、rzmre 融资买入额、rzche 融资偿还额（元）；rqyl 融券余量、rqmcl 融券卖出量、rqchl 融券偿还量（股/份）；**上交所不披露融券余额 rqylje（全为 null）**，故归一化无 shortBalance。pageSize 上限 2000，单日总量可超过（2026-12-02 total=2,020），用 total/page/pageCount 续翻；非交易日/未发布日 data 为空数组 → rows:[] 且 date 回读 detailsDate，不伪造数据。披露节奏 T+1：2026-12-04 00:18 实测最新可用的 2026-12-02（2,020 行），2026-12-03 尚未发布（空）。date 省略时默认上海时区前一自然日（通常为空，调用方应显式传最近已披露交易日）。",
  buildRequest: (values) => {
    const date = values.date === undefined ? defaultSseMarginDate() : String(values.date);
    const compactDate = date.replaceAll("-", "");
    const page = values.page;
    const query = new URLSearchParams({
      jsonCallBack: "cb",
      tabType: "mxtype",
      // Compact `YYYYMMDD` is the only format the vendor matches (see notes).
      detailsDate: compactDate,
      isPagination: "true",
      "pageHelp.pageSize": String(values.pageSize),
      "pageHelp.pageNo": String(page),
      "pageHelp.beginPage": String(page),
      "pageHelp.cacheSize": "1",
      "pageHelp.endPage": String(page),
    });
    return {
      url: `${SSE_URL}?${query.toString()}`,
      headers: upstreamHeaders(SSE_REFERER),
    };
  },
  read: (fetchResponse) => fetchResponse.text(),
  parse: (raw) => {
    const payload = expectRecord(parseJsonp(raw, "sse margin"), "sse margin payload");
    const date = isoFromCompact(payload.detailsDate);
    const pageHelp = expectRecord(payload.pageHelp, "sse margin .pageHelp");
    const total = toFiniteNumber(pageHelp.total);
    if (total === undefined) {
      throw new Error('sse margin .pageHelp is missing a numeric "total"');
    }
    // An empty page (holiday / not yet published) carries `data: []` but still
    // echoes `detailsDate`; keep the date and report zero rows.
    const data = pageHelp.data === null || pageHelp.data === undefined ? [] : pageHelp.data;
    const rows = expectArray(data, "sse margin .pageHelp.data").map((entry, index) => {
      const record = expectRecord(entry, `sse margin row ${index}`);
      const code = toTrimmedString(record.stockCode);
      if (!code || !/^\d{6}$/.test(code)) {
        throw new Error(`sse margin row ${index} has an unusable stockCode: ${String(code)}`);
      }
      const name = toTrimmedString(record.securityAbbr);
      if (!name) {
        throw new Error(`sse margin row ${index} (${code}) is missing securityAbbr`);
      }
      return {
        symbol: `${code}.SH`,
        name,
        financingBalance: toFiniteNumber(record.rzye) ?? null,
        financingBuy: toFiniteNumber(record.rzmre) ?? null,
        financingRepay: toFiniteNumber(record.rzche) ?? null,
        shortBalanceVolume: toFiniteNumber(record.rqyl) ?? null,
        shortSellVolume: toFiniteNumber(record.rqmcl) ?? null,
        shortRepayVolume: toFiniteNumber(record.rqchl) ?? null,
      };
    });
    return {
      date,
      total,
      page: toFiniteNumber(pageHelp.pageNo) ?? 1,
      pageCount: toFiniteNumber(pageHelp.pageCount) ?? (total > 0 ? 1 : 0),
      rows,
    };
  },
});
