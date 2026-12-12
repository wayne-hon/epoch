import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  exchangeOf,
  expectArray,
  expectRecord,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * 巨潮资讯网公告检索 (`POST /new/hisAnnouncement/query`, form-encoded).
 *
 * The endpoint is POST-only: the same form sent as a GET query string answers
 * HTTP 500 (HTML error page, 32KB), while the form-encoded POST answers JSON.
 * The vendor also requires the `stock` value to be `<code>,<orgId>` — a bare
 * `stock=600519` returns HTTP 200 with `totalRecordNum: 0` (measured), so
 * `orgId` is a required param here rather than something this endpoint could
 * discover in the same request. How to obtain it is in `notes`.
 *
 * `announcementTime` is Unix **milliseconds** at Beijing midnight of the
 * disclosure date: `1735315200000` is 2024-12-27T16:00Z = 2024-12-28 00:00
 * Asia/Shanghai. Formatting it with UTC would shift every date one day back,
 * so `publishedAt` is computed after adding +08:00.
 *
 * `announcements` is `null` (not `[]`) when nothing matches — a weekend, an
 * empty range or a page past the end — which parses to an empty array.
 */

const CNINFO_URL = "https://www.cninfo.com.cn/new/hisAnnouncement/query";
const CNINFO_REFERER = "https://www.cninfo.com.cn/";
/** PDF/files live on the static host; `adjunctUrl` is a path below it. */
const CNINFO_STATIC_ORIGIN = "https://static.cninfo.com.cn";
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1_000;
const MAX_PAGE_SIZE = 100;

const params = z
  .object({
    /** Platform symbol (`600519`, `600519.SH`, `000001.SZ`, `920000.BJ`). */
    symbol: z
      .string()
      .regex(/^\d{6}(?:\.(?:SH|SZ|BJ))?$/, 'symbol must look like "600519" or "600519.SH"'),
    /**
     * 巨潮 internal organisation id, e.g. `gssh0600519` (贵州茅台), `gssz0000001`
     * (平安银行), `gfbj0832000` (北交所). Required — see `notes`.
     */
    orgId: z
      .string()
      .regex(/^[A-Za-z0-9]{4,24}$/, 'orgId must look like "gssh0600519" (use topSearch/query)'),
    /** Inclusive disclosure-date window start. */
    from: z.iso.date(),
    /** Inclusive disclosure-date window end. */
    to: z.iso.date(),
    /** Announcements per page (vendor `pageSize`). */
    pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(30),
    /** 1-based page number (vendor `pageNum`). */
    page: z.coerce.number().int().min(1).default(1),
  })
  .refine((values) => values.from <= values.to, {
    message: "from must be earlier than or equal to to",
    path: ["from"],
  });

const announcement = z.object({
  title: z.string().min(1),
  /** Disclosure date (`YYYY-MM-DD`) in Asia/Shanghai. */
  publishedAt: z.iso.date(),
  /** Absolute PDF/HTML URL, or `null` when the vendor supplied no attachment. */
  url: z.url().nullable(),
  /** Vendor announcement id (useful as a stable key across pages). */
  announcementId: z.string().nullable(),
  /** Security short name as the vendor reported it. */
  secName: z.string().nullable(),
});

const response = z.object({
  /** Total matches across all pages (`totalRecordNum`). */
  total: z.number().int().nonnegative(),
  announcements: z.array(announcement),
});

/** Share the platform's exchange suffix rules so `plate` matches the market. */
function plateOf(symbol: string): "sh" | "sz" | "bj" {
  const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(symbol);
  if (!match) throw new Error(`invalid A-share symbol "${symbol}"`);
  const suffix = match[2];
  const exchange = suffix ?? exchangeOf(match[1] as string);
  if (exchange === "SH") return "sh";
  if (exchange === "SZ") return "sz";
  if (exchange === "BJ") return "bj";
  // Unknown prefix: let the vendor decide instead of guessing a market.
  throw new Error(
    `cannot resolve the exchange of "${symbol}" (use the .SH/.SZ/.BJ suffix for ambiguous codes)`,
  );
}

/** Beijing calendar date of an epoch-millisecond disclosure timestamp. */
function beijingDate(epochMs: number): string {
  const date = new Date(epochMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
  if (!z.iso.date().safeParse(date).success) {
    throw new Error(`cninfo announcementTime is out of range: ${epochMs}`);
  }
  return date;
}

/** `finalpage/2024-12-28/1222168020.PDF` → absolute static.cninfo.com.cn URL. */
function announcementUrl(value: unknown): string | null {
  const path = toTrimmedString(value);
  if (!path) return null;
  if (/^[a-z]+:/i.test(path)) {
    try {
      const url = new URL(path);
      return url.protocol === "https:" && url.hostname === "static.cninfo.com.cn"
        ? url.toString()
        : null;
    } catch {
      return null;
    }
  }
  return `${CNINFO_STATIC_ORIGIN}/${path.replace(/^\/+/, "")}`;
}

export const equityAnnouncementsEndpoint = defineEndpoint({
  id: "cn.equity.announcements",
  title: "个股公告检索（巨潮资讯网）",
  category: "equity",
  provider: "cninfo",
  sourceUrl: CNINFO_URL,
  params,
  sampleParams: {
    symbol: "600519.SH",
    orgId: "gssh0600519",
    from: "2024-01-01",
    to: "2024-12-31",
    pageSize: 5,
  },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 60,
  authRequired: false,
  tier: "certified",
  notes:
    "巨潮资讯网 hisAnnouncement/query（**POST**，application/x-www-form-urlencoded；GET 同参数返回 500 HTML，故本接口必须 POST），需 Referer。**orgId 必填**：`stock` 上游要求 `<code>,<orgId>`，只传代码会 200 但 totalRecordNum=0（实测 600519 裸代码 0 条 vs 带 gssh0600519 68 条）。orgId 获取：POST `https://www.cninfo.com.cn/new/information/topSearch/query`（form: keyWord=600519&maxNum=10）返回 [{code,orgId,zwjc,...}]；或静态映射 `https://www.cninfo.com.cn/new/data/szse_stock.json`（stockList[].orgId，~593KB，适合批量缓存）。plate 由 symbol 推导（SH→sh/SZ→sz/BJ→bj），北交所需带 .BJ（裸 9xxxxx 与沪 B 股歧义）；column 固定 szse（巨潮后端列，沪/深/京均适用）。**announcementTime 是北京时间零点的 epoch 毫秒**（1735315200000 = 2024-12-28 00:00 +08），按 UTC 直接格式化会整体错一天，故 publishedAt 用 +08:00 换算。totalRecordNum 为全量匹配数；当日/区间无数据或页码越界时 announcements 为 null → []，不报错。adjunctUrl 为相对路径，拼 `https://static.cninfo.com.cn/`；只接受该静态域或相对路径。披露日期口径为公告披露日（非交易日也会出现），PDF 内容需另行下载解析。2024-01-01~2024-12-31 的 600519 实测 68 条、5 条/页 86–195ms。",
  buildRequest: (values) => {
    const match = /^(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(String(values.symbol));
    if (!match?.[1]) throw new Error(`invalid A-share symbol "${String(values.symbol)}"`);
    const form = new URLSearchParams({
      pageNum: String(values.page),
      pageSize: String(values.pageSize),
      column: "szse",
      tabName: "fulltext",
      plate: plateOf(String(values.symbol)),
      stock: `${match[1]},${values.orgId}`,
      seDate: `${values.from}~${values.to}`,
    });
    return {
      url: CNINFO_URL,
      method: "POST",
      headers: {
        ...upstreamHeaders(CNINFO_REFERER),
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
      body: form.toString(),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "cninfo announcements");
    const total = toFiniteNumber(root.totalRecordNum);
    if (total === undefined) {
      throw new Error('cninfo announcements is missing a numeric "totalRecordNum"');
    }
    // `null` is the vendor's empty result (no match / page past the end).
    const list =
      root.announcements === null || root.announcements === undefined ? [] : root.announcements;
    const announcements = expectArray(list, "cninfo announcements .announcements").map(
      (entry, index) => {
        const record = expectRecord(entry, `cninfo announcement ${index}`);
        const title =
          toTrimmedString(record.announcementTitle) ?? toTrimmedString(record.shortTitle);
        if (!title) {
          throw new Error(`cninfo announcement ${index} is missing announcementTitle`);
        }
        const time = toFiniteNumber(record.announcementTime);
        if (time === undefined || time <= 0) {
          throw new Error(`cninfo announcement ${index} has an unusable announcementTime`);
        }
        return {
          title,
          publishedAt: beijingDate(time),
          url: announcementUrl(record.adjunctUrl),
          announcementId: toTrimmedString(record.announcementId) ?? null,
          secName: toTrimmedString(record.secName) ?? null,
        };
      },
    );
    return { total, announcements };
  },
  // `total` counts every match; the probe should report the rows of this page.
  rows: (data) => {
    const record = data as { announcements?: unknown[] };
    return Array.isArray(record.announcements) ? record.announcements.length : 0;
  },
});
