import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  collapseWhitespace,
  expectArray,
  expectRecord,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Shanghai Stock Exchange 每日交易信息 (showTradePublicFile.do).
 *
 * The SSE publishes this report as a JSONP-wrapped *fixed-width text file*:
 * `fileContents` is an array of lines, not records. We normalise what is
 * stable and machine-readable today — the ranked summary rows (`(1) 600881
 * 亚泰集团 …`) with their section heading — and keep the remaining columns as a
 * collapsed `detail` string. Typing every column of every section is deferred
 * until the format proves stable; pretending otherwise would create a schema
 * that breaks silently.
 *
 * Certified tier is not warranted: measured latency ranges 0.4–1.5s and the
 * file layout is the most volatile of the first batch, hence `probation`.
 */

const SSE_URL = "https://query.sse.com.cn/infodisplay/showTradePublicFile.do";
const SSE_REFERER = "https://www.sse.com.cn/";

/** `    (1)  600881      亚泰集团      10.50%       215150438           46165.52` */
const SUMMARY_ROW = /^\s*\((\d+)\)\s+(\d{6})\s+(\S+)\s+(.*)$/;
/** `一、有价格涨跌幅限制的日收盘价格涨幅偏离值达到7%的前五只证券:` */
const SECTION_LINE = /^\s*[一二三四五六七八九十]+、/;
/** ` 1、A股` */
const GROUP_LINE = /^\s*\d+、\s*(\S.*)$/;

const params = z.object({
  date: z.iso.date(),
});

const row = z.object({
  rank: z.number().int().positive(),
  symbol: z.string().min(1),
  name: z.string().min(1),
  section: z.string(),
  group: z.string().nullable(),
  /** Remaining vendor columns (偏离值/成交量/成交金额 or similar), whitespace-collapsed. */
  detail: z.string(),
});

const response = z.object({
  date: z.iso.date(),
  rows: z.array(row),
});

export const sseLhbEndpoint = defineEndpoint({
  id: "cn.lhb.sse",
  title: "上交所每日交易信息（公开文件）",
  category: "equity",
  provider: "sse",
  sourceUrl: SSE_URL,
  params,
  sampleParams: { date: "2025-11-20" },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 600,
  authRequired: false,
  tier: "probation",
  notes:
    "上交所 showTradePublicFile.do：JSONP 包裹的定宽文本（fileContents 逐行），rows 只归一化汇总表行（排名/代码/简称/章节）并把其余列折叠进 detail，完整字段解析留后续。实测 0.36–1.5s，偏慢；需 Referer。symbol 按上交所加 .SH。",
  buildRequest: (values) => ({
    url: `${SSE_URL}?jsonCallBack=cb&isPagination=true&dateTx=${encodeURIComponent(String(values.date))}&_=1`,
    headers: upstreamHeaders(SSE_REFERER),
  }),
  read: (fetchResponse) => fetchResponse.text(),
  parse: (raw) => {
    const payload = expectRecord(parseJsonp(raw), "sse public file");
    const date = toTrimmedString(payload.dateTx);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error('sse public file is missing a "dateTx" date');
    }
    const lines = expectArray(payload.fileContents, "sse public file .fileContents");

    const rows: Array<z.infer<typeof row>> = [];
    let section = "";
    let group: string | null = null;
    for (const line of lines) {
      if (typeof line !== "string") continue;
      if (SECTION_LINE.test(line)) {
        section = collapseWhitespace(line);
        group = null;
        continue;
      }
      const groupMatch = GROUP_LINE.exec(line);
      if (groupMatch?.[1]) {
        group = collapseWhitespace(groupMatch[1]);
        continue;
      }
      const match = SUMMARY_ROW.exec(line);
      if (!match) continue;
      const [, rank, code, name, detail] = match as unknown as [
        string,
        string,
        string,
        string,
        string,
      ];
      rows.push({
        rank: Number(rank),
        symbol: `${code}.SH`,
        name,
        section,
        group,
        detail: collapseWhitespace(detail ?? ""),
      });
    }

    return { date, rows };
  },
});

/**
 * SSE wraps the JSON in `cb(...)`; tolerate a bare JSON body too so a future
 * `jsonCallBack` change does not turn into a schema failure.
 */
function parseJsonp(raw: unknown): unknown {
  if (typeof raw === "string") {
    const trimmed = raw.trim().replace(/;+\s*$/, "");
    const wrapped = /^[A-Za-z_$][\w$.]*\(\s*([\s\S]*)\)$/.exec(trimmed);
    const json = wrapped?.[1] ?? trimmed;
    try {
      return JSON.parse(json);
    } catch {
      throw new Error(`sse public file is neither JSONP nor JSON: ${trimmed.slice(0, 80)}`);
    }
  }
  return raw;
}
