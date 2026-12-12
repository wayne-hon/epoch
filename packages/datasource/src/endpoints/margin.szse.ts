import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  asRecord,
  expectArray,
  expectRecord,
  readConditionDefault,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Shenzhen Stock Exchange margin-trading totals (融资融券交易总量, CATALOGID=1837_xxpl).
 *
 * One report tab for one trading day: the response is a JSON array of tabs with
 * `metadata` (including the echoed `subname`/`txtDate`) and a `data` array that
 * holds a single aggregate row. The six vendor fields are the whole report:
 *
 * | vendor key | meaning                        | unit        |
 * | ---------- | ------------------------------ | ----------- |
 * | `jrrzmr`   | 融资买入额 (margin purchases)   | 亿元        |
 * | `jrrzye`   | 融资余额 (margin balance)       | 亿元        |
 * | `jrrjmc`   | 融券卖出量 (short sales)        | 亿股/亿份   |
 * | `jrrjyl`   | 融券余量 (short balance volume) | 亿股/亿份   |
 * | `jrrjye`   | 融券余额 (short balance)        | 亿元        |
 * | `jrrzrjye` | 融资融券余额 (total balance)    | 亿元        |
 *
 * Non-trading days answer with `data: []` and an empty `metadata.subname`; the
 * requested date is recovered from `metadata.conditions[0].defaultValue`, so an
 * empty day still yields a dated, empty payload instead of a decode failure.
 * Omitting `date` does **not** mean "latest": the vendor then replies with the
 * whole history since 2010 (measured: 4,050 rows, ~447KB) and no date column, so
 * the endpoint defaults to the previous calendar day (Asia/Shanghai) instead.
 */

const SZSE_REPORT_URL = "https://www.szse.cn/api/report/ShowReport/data";
const SZSE_REFERER = "https://www.szse.cn/";
const MARGIN_CATALOG_ID = "1837_xxpl";

const params = z.object({
  /**
   * Trading day (`YYYY-MM-DD`). Defaults to the previous calendar day in
   * Asia/Shanghai: margin data is published T+1, so "yesterday" is the latest
   * day that can exist; weekends/holidays return an empty `rows` array.
   */
  date: z.iso.date().optional(),
});

const row = z.object({
  /** 融资买入额 (亿元). */
  marginBuyAmount: z.number().nonnegative().nullable(),
  /** 融资余额 (亿元). */
  marginBalance: z.number().nonnegative().nullable(),
  /** 融券卖出量 (亿股/亿份). */
  shortSellVolume: z.number().nonnegative().nullable(),
  /** 融券余量 (亿股/亿份). */
  shortBalanceVolume: z.number().nonnegative().nullable(),
  /** 融券余额 (亿元). */
  shortBalance: z.number().nonnegative().nullable(),
  /** 融资融券余额 (亿元). */
  totalBalance: z.number().nonnegative().nullable(),
});

const response = z.object({
  /** Trading day the rows belong to (recovered from the report metadata). */
  date: z.iso.date(),
  rows: z.array(row),
});

/** One JSON report tab; `metadata` and `data` are both optional in practice. */

/**
 * Previous calendar day in Asia/Shanghai, as the default margin date.
 *
 * Pure with respect to its argument (the endpoint's `buildRequest` passes the
 * current clock): T-1 is the latest day whose T+1 publication can already exist.
 */
export function defaultMarginDate(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1_000 - 24 * 60 * 60 * 1_000);
  return shifted.toISOString().slice(0, 10);
}

function usableDate(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  return text && z.iso.date().safeParse(text).success ? text : undefined;
}

export const marginSzseEndpoint = defineEndpoint({
  id: "cn.margin.szse",
  title: "深交所融资融券交易总量（按日）",
  category: "market",
  provider: "szse",
  sourceUrl: `${SZSE_REPORT_URL}?CATALOGID=${MARGIN_CATALOG_ID}`,
  params,
  // A fixed past trading day keeps the probe reproducible (the value never changes).
  sampleParams: { date: "2026-12-02" },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 300,
  authRequired: false,
  tier: "certified",
  notes:
    "深交所 CATALOGID=1837_xxpl「融资融券交易总量」，需 Referer。单位：融资买入额/融资余额/融券余额/融资融券余额 = 亿元，融券卖出量/融券余量 = 亿股（基金为亿份）；上游字段 jrrzmr/jrrzye/jrrjmc/jrrjyl/jrrjye/jrrzrjye。一个交易日一行；非交易日返回空 rows 且 metadata.subname 为空，日期回读 conditions.txtDate，不伪造日期。**date 省略时取上海时区的前一自然日**（T+1 披露；周一/节假日前自然日无数据，返回空数组而非报错）；上游在完全不带 txtDate 时返回 2010 年至今全量（4050 行、无日期列），故本接口始终显式发送 txtDate。2026-12-03 实测：2026-12-02 一行（融资买入 958.75 亿、融资余额 10,445.47 亿、融券余额 111.69 亿、两融余额 10,557.16 亿）、20 行 JSON 2704 bytes、~153ms；2026-11-29（周日）date 回读 2026-11-29、rows=[]。",
  buildRequest: (values) => {
    const date = usableDate(values.date) ?? defaultMarginDate();
    const query = new URLSearchParams({
      SHOWTYPE: "JSON",
      CATALOGID: MARGIN_CATALOG_ID,
      TABKEY: "tab1",
      txtDate: date,
      random: "0.9",
    });
    return {
      url: `${SZSE_REPORT_URL}?${query.toString()}`,
      headers: upstreamHeaders(SZSE_REFERER),
    };
  },
  parse: (raw) => {
    const tabs = expectArray(raw, "szse margin report");
    const rows: Array<z.infer<typeof row>> = [];
    let date: string | undefined;

    for (const tab of tabs) {
      const record = expectRecord(tab, "szse margin report tab");
      const metadata = asRecord(record.metadata);
      if (metadata) {
        date ??=
          usableDate(metadata.subname) ?? usableDate(readConditionDefault(metadata, "txtDate"));
      }
      const data = record.data;
      if (data === null || data === undefined) continue;
      for (const entry of expectArray(data, "szse margin report tab .data")) {
        const line = expectRecord(entry, "szse margin report row");
        rows.push({
          marginBuyAmount: toFiniteNumber(line.jrrzmr) ?? null,
          marginBalance: toFiniteNumber(line.jrrzye) ?? null,
          shortSellVolume: toFiniteNumber(line.jrrjmc) ?? null,
          shortBalanceVolume: toFiniteNumber(line.jrrjyl) ?? null,
          shortBalance: toFiniteNumber(line.jrrjye) ?? null,
          totalBalance: toFiniteNumber(line.jrrzrjye) ?? null,
        });
      }
    }

    if (!date) {
      throw new Error(
        "szse margin report did not carry a usable trading date (subname/txtDate missing)",
      );
    }
    return { date, rows };
  },
});
