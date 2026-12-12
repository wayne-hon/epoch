import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  asRecord,
  expectArray,
  expectRecord,
  toExchangeSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Shenzhen Stock Exchange 龙虎榜 (dragon-tiger list, CATALOGID=1842_xxpl).
 *
 * The vendor returns a JSON array of report tabs, each carrying `metadata`
 * (including the day's `recordcount` and the `txtStart` condition) and a page
 * of `data` rows. Column names are stable vendor keys: `dqrq` date, `zqdm`
 * code, `zqjc` name, `cjje` turnover in 亿元, `cjsl` volume, `plyy` disclosure
 * reason. `bz` is HTML we drop.
 *
 * The page size is fixed server-side at 10 rows, so `page`/`total` are part of
 * the contract instead of hiding the truncation.
 */

const SZSE_REPORT_URL = "https://www.szse.cn/api/report/ShowReport/data";
const SZSE_REFERER = "https://www.szse.cn/disclosure/supervision/dealinfo/index.html";

const params = z.object({
  date: z.iso.date(),
  page: z.coerce.number().int().min(1).max(100).default(1),
});

const row = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  /** Turnover in 亿元; null when the vendor prints "-". */
  amount: z.number().nonnegative().nullable(),
  reason: z.string(),
});

const response = z.object({
  date: z.iso.date(),
  /** Total rows the vendor reports for the day (all pages). */
  total: z.number().int().nonnegative().nullable(),
  rows: z.array(row),
});

export const szseLhbEndpoint = defineEndpoint({
  id: "cn.lhb.szse",
  title: "深交所龙虎榜（竞价交易公开信息）",
  category: "equity",
  provider: "szse",
  sourceUrl: SZSE_REPORT_URL,
  params,
  sampleParams: { date: "2025-11-20", page: 1 },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 600,
  authRequired: false,
  tier: "certified",
  notes:
    "深交所 CATALOGID=1842_xxpl；amount 为成交金额（亿元，上游 cjje 字符串）；每页固定 10 行，total 为当日记录数，翻页用 page。需 Referer。历史数据不变，缓存 10min。",
  buildRequest: (values) => {
    const date = String(values.date);
    const query = new URLSearchParams({
      SHOWTYPE: "JSON",
      CATALOGID: "1842_xxpl",
      TABKEY: "tab1",
      txtStart: date,
      txtEnd: date,
      PAGENO: String(values.page),
      random: "0.9",
    });
    return {
      url: `${SZSE_REPORT_URL}?${query.toString()}`,
      headers: upstreamHeaders(SZSE_REFERER),
    };
  },
  parse: (raw) => {
    const tabs = expectArray(raw, "szse report");
    const rows: Array<z.infer<typeof row>> = [];
    let total: number | null = null;
    let rowDate: string | undefined;
    let conditionDate: string | undefined;

    for (const tab of tabs) {
      const record = expectRecord(tab, "szse report tab");
      const metadata = asRecord(record.metadata);
      if (metadata) {
        if (total === null) total = toFiniteNumber(metadata.recordcount) ?? null;
        if (!conditionDate) conditionDate = readConditionDate(metadata);
      }
      const data = record.data;
      if (data === null || data === undefined) continue;
      for (const entry of expectArray(data, "szse report tab .data")) {
        const line = expectRecord(entry, "szse report row");
        const code = toTrimmedString(line.zqdm);
        const name = toTrimmedString(line.zqjc);
        if (!code || !name) continue;
        if (!rowDate) rowDate = toTrimmedString(line.dqrq);
        rows.push({
          symbol: toExchangeSymbol(code),
          name,
          amount: toFiniteNumber(line.cjje) ?? null,
          reason: toTrimmedString(line.plyy) ?? "",
        });
      }
    }

    // `parse` receives only the body, so the requested day is recovered from the
    // vendor's own `txtStart` condition (present even when the page is empty).
    const date = rowDate ?? conditionDate;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`szse report did not carry a usable disclosure date (got "${date ?? ""}")`);
    }
    return { date, total, rows };
  },
});

/** The report echoes its query in `metadata.conditions` (`txtStart`). */
function readConditionDate(metadata: Record<string, unknown>): string | undefined {
  const conditions = metadata.conditions;
  if (!Array.isArray(conditions)) return undefined;
  for (const condition of conditions) {
    const record = asRecord(condition);
    if (record?.name === "txtStart") return toTrimmedString(record.defaultValue);
  }
  return undefined;
}
