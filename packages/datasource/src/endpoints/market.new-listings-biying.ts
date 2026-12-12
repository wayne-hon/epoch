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
 * 新股发行日历（必盈 `/hslt/new/{licence}`）。
 *
 * 实测（2026-12-09）：HTTP 200 / **1.52 MB / 4,042 行**（含 2010 年以来的全部发行记录），
 * 且 `st`/`et` 参数**被忽略**（同一份 payload）——所以窗口裁剪必须在本端点做，
 * 否则一次请求就把五年的发行表塞进内存。缓存 1 小时（发行日历一天只变一次）。
 *
 * 字段 `{zqdm, zqjc, sgdm, fxsl, swfxsl, sgsx, dgsz, sgrq, fxjg, zxj, srspj,
 * zqgbrq, zqjkrq, ssrq, syl, hysyl, wszql, yzbsl, zf, yqhl, zyyw}`。
 *
 * 归一化只保留**单位明确**的字段：`fxsl`/`swfxsl`/`sgsx` 为股，`fxjg` 为元，
 * `syl`/`hysyl` 为倍，日期原样；`dgsz`（顶格申购市值）、`wszql`、`yzbsl`、`zf`、
 * `yqhl` 厂商未给出单位（docx 缺失），**不进归一化输出**，避免把 7.5 万还是 75 万
 * 这种猜测写进 UI。
 */

export const BIYING_NEW_LISTINGS_ENDPOINT_ID = "cn.market.new_listings_biying";
export const BIYING_NEW_LISTINGS_URL = `${BIYING_BASE_URL}/hslt/new`;

const DAY_MS = 86_400_000;
const MIN_WINDOW_DAYS = 3;
const MAX_WINDOW_DAYS = 120;

const params = z.object({
  /** Window over 申购日期 (or 上市日期 when 申购日期 is missing); default today-7..today+30. */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const row = z.object({
  code: z.string(),
  name: z.string(),
  subscribeCode: z.string().nullable(),
  /** 发行数量（股）。 */
  issueShares: z.number().nonnegative().nullable(),
  /** 网上发行数量（股）。 */
  onlineIssueShares: z.number().nonnegative().nullable(),
  /** 申购上限（股）。 */
  subscribeLimit: z.number().nonnegative().nullable(),
  /** 发行价（元）。 */
  issuePrice: z.number().positive().nullable(),
  /** 申购日期（YYYY-MM-DD）。 */
  subscribeDate: z.iso.date().nullable(),
  /** 中签公布日。 */
  resultDate: z.iso.date().nullable(),
  /** 缴款日。 */
  paymentDate: z.iso.date().nullable(),
  /** 上市日期。 */
  listDate: z.iso.date().nullable(),
  /** 发行市盈率（倍）。 */
  issuePe: z.number().positive().nullable(),
  /** 行业市盈率（倍）。 */
  industryPe: z.number().positive().nullable(),
  /** 主营业务（厂商原文）。 */
  business: z.string().nullable(),
});

const response = z.object({
  /** Echoed so callers know which window was applied (vendor ignores st/et). */
  from: z.iso.date(),
  to: z.iso.date(),
  rows: z.array(row),
});

function isoDate(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  return text !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : undefined;
}

function positive(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined || parsed <= 0 ? undefined : parsed;
}

function nonNegative(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined || parsed < 0 ? undefined : Math.round(parsed);
}

/** Asia/Shanghai calendar day of an instant, as `YYYY-MM-DD`. */
function shanghaiToday(nowMs: number): string {
  return new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);
}

function shiftDate(isoDateText: string, days: number): string {
  return new Date(Date.parse(`${isoDateText}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** Recover the caller's window from the echoed request URL (vendor ignores it). */
function windowFromUrl(url: unknown): { from?: string; to?: string; limit?: number } {
  if (typeof url !== "string") return {};
  try {
    const query = new URL(url).searchParams;
    const from = query.get("st");
    const to = query.get("et");
    const limit = query.get("lt");
    return {
      ...(from !== null && /^\d{8}$/.test(from)
        ? { from: `${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6, 8)}` }
        : {}),
      ...(to !== null && /^\d{8}$/.test(to)
        ? { to: `${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6, 8)}` }
        : {}),
      ...(limit !== null && Number.isInteger(Number(limit)) && Number(limit) > 0
        ? { limit: Number(limit) }
        : {}),
    };
  } catch {
    return {};
  }
}

export function parseBiyingNewListings(
  raw: unknown,
  options: { from?: string; to?: string; limit?: number; now?: number } = {},
): z.infer<typeof response> {
  const items = expectArray(raw, `${BIYING_NEW_LISTINGS_ENDPOINT_ID} body`);
  const now = options.now ?? Date.now();
  const to = options.to ?? shiftDate(shanghaiToday(now), 30);
  const from = options.from ?? shiftDate(shanghaiToday(now), -7);
  if (from > to) throw new Error(`from (${from}) must not be after to (${to})`);
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
  if (span < MIN_WINDOW_DAYS || span > MAX_WINDOW_DAYS) {
    throw new Error(`window must be between ${MIN_WINDOW_DAYS} and ${MAX_WINDOW_DAYS} days`);
  }
  const limit = options.limit ?? 200;

  const rows: z.infer<typeof row>[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const code = toTrimmedString(record.zqdm);
    const name = toTrimmedString(record.zqjc);
    if (code === undefined || name === undefined) continue;
    const subscribeDate = isoDate(record.sgrq) ?? null;
    const listDate = isoDate(record.ssrq) ?? null;
    const inWindow = [subscribeDate, listDate].some(
      (value) => value !== null && value >= from && value <= to,
    );
    if (!inWindow) continue;
    rows.push({
      code,
      name,
      subscribeCode: toTrimmedString(record.sgdm) ?? null,
      issueShares: nonNegative(record.fxsl) ?? null,
      onlineIssueShares: nonNegative(record.swfxsl) ?? null,
      subscribeLimit: nonNegative(record.sgsx) ?? null,
      issuePrice: positive(record.fxjg) ?? null,
      subscribeDate,
      resultDate: isoDate(record.zqgbrq) ?? null,
      paymentDate: isoDate(record.zqjkrq) ?? null,
      listDate,
      issuePe: positive(record.syl) ?? null,
      industryPe: positive(record.hysyl) ?? null,
      business: toTrimmedString(record.zyyw) ?? null,
    });
  }
  rows.sort((left, right) =>
    (left.subscribeDate ?? left.listDate ?? "").localeCompare(
      right.subscribeDate ?? right.listDate ?? "",
    ),
  );
  return { from, to, rows: rows.slice(0, limit) };
}

export function createBiyingNewListingsEndpoint(
  options: BiyingCredentialOptions & { now?: () => number } = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: BIYING_NEW_LISTINGS_ENDPOINT_ID,
    title: "新股发行日历（必盈数据 hslt/new）",
    category: "market",
    provider: "biying",
    sourceUrl: BIYING_NEW_LISTINGS_URL,
    params,
    sampleParams: { from: "2026-12-01", to: "2026-12-31", limit: 50 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 3600,
    authRequired: true,
    tier: "probation",
    capability: "market.new_listings.cn",
    vendor: "biying",
    notes:
      "GET /hslt/new/{licence}：单次 1.5MB/4,042 行（2010 年至今），`st/et` 被忽略——窗口（默认 今日-7..今日+30，3–120 天）在本端点裁剪，limit 1–500，缓存 1h。" +
      "只归一化单位明确的字段（发行/网上发行数量股、申购上限股、发行价元、市盈率倍、日期），`dgsz`/`wszql`/`yzbsl`/`zf`/`yqhl` 厂商未给单位，不输出。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_NEW_LISTINGS_ENDPOINT_ID);
      const today = shanghaiToday(now());
      const to = values.to === undefined ? shiftDate(today, 30) : String(values.to);
      const from = values.from === undefined ? shiftDate(today, -7) : String(values.from);
      const limit = values.limit === undefined ? 200 : Number(values.limit);
      const query = new URLSearchParams({
        st: from.replaceAll("-", ""),
        et: to.replaceAll("-", ""),
        lt: String(limit),
      });
      return {
        url: `${BIYING_NEW_LISTINGS_URL}/${key}?${query.toString()}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse) => ({
      raw: await fetchResponse.json(),
      url: (fetchResponse as { url?: unknown }).url,
    }),
    parse: (body) => {
      const record =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      const raw = record !== undefined && Array.isArray(record.raw) ? record.raw : body;
      const url = record === undefined ? undefined : record.url;
      const window = windowFromUrl(url);
      return parseBiyingNewListings(raw, {
        ...(window.from === undefined ? {} : { from: window.from }),
        ...(window.to === undefined ? {} : { to: window.to }),
        ...(window.limit === undefined ? {} : { limit: window.limit }),
        now: now(),
      });
    },
  });
}

export const biyingNewListingsEndpoint: EndpointDefinition = createBiyingNewListingsEndpoint();
