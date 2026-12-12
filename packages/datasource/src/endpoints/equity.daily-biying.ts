import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { DatasourceError } from "../errors";
import type { FetchResponseLike } from "../transport";
import { BY_API_KEY_ENV, defaultVendorEnv, type VendorEnv } from "../vendors";
import {
  asRecord,
  exchangeOf,
  expectArray,
  expectRecord,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * Daily OHLCV bars from Biying (必盈数据) `GET /hsstock/history/{code}.{market}/{level}/{fq}/{licence}`.
 *
 * Contract (official docx plus live probes; see `docs/subsystems/biying.md`):
 * - the **licence travels in the path**, not in a header, so request URLs are
 *   secrets: nothing in this layer logs a URL, and errors only name the
 *   endpoint. `buildRequest` is the one place that appends the key;
 * - symbol shape is `600519.SH` (market suffix required by the vendor); this
 *   endpoint accepts the platform's bare `600519` and resolves the suffix by
 *   the same prefix ranges the other A-share sources use. BSE (`xxx.BJ`) lives
 *   on a different vendor path (`/bj/history/{code}/d/{fq}/{licence}`, verified
 *   2026-12-07: 920000 returned 1,193 bars for 2022-01-01..today);
 * - `level` is fixed to `d` here; `fq` is `f` (前复权, vendor default) / `b`
 *   (后复权) / `n` (不复权) for daily data (minute levels only accept `n`);
 * - `st`/`et` are `YYYYMMDD` inclusive dates; omitting both returns **all**
 *   history, so the endpoint always sends a bounded window (derived from
 *   `limit` when the caller omits `from`/`to`) and refuses a window wider than
 *   ten years at the params layer;
 * - `lt` is the "latest N rows inside the window" cap (verified: `lt=2` on a
 *   5-day window returned the last two trading days, ascending);
 * - the body is a **bare JSON array** (no envelope), one object per bar:
 *   `{ a: 成交额(元), c: 收盘, h: 最高, l: 最低, o: 开盘, pc: 前收, sf: 停牌,
 *   t: "YYYY-MM-DD", v: 成交量(手) }`. `v` is in **手** and is converted ×100
 *   to the platform's 股 (verified against Fuyao's exact share count and
 *   `a / (v × 100)` ≈ 均价);
 * - errors are HTTP-status based (a bad licence answered `404` with
 *   `{ code: 404, message: "Licence证书不存在", reason: "not_found" }`). A
 *   body-level `{ code, message }` object served with HTTP 200 is also mapped
 *   defensively, because the docx only documents the success arrays.
 *
 * Normalised shape: `{ symbol?, bars: [{ date, open, high, low, close, volume,
 * amount? }] }` — the same shape as the other `equity.daily.cn` endpoints.
 * `volume` is 股, `amount` is the vendor turnover in 元. `symbol` is recovered
 * from the request URL when the transport exposes it (the payload carries no
 * symbol) and omitted otherwise rather than invented.
 *
 * Credentials: the key is captured at construction when one is injected
 * (`createBiyingDailyEndpoint({ apiKey })` or `{ env }`); the built-in instance
 * additionally re-reads `process.env.BY_API_KEY` at request time because
 * `.epoch/secret.json` is loaded by `loadRootEnv()` *after* package imports.
 * Without a key `buildRequest` throws before any transport call, and capability
 * resolution already excludes the vendor (`requiresEnv`).
 */

export const BIYING_BASE_URL = "https://api.biyingapi.com";
/** Bulk "all stocks" endpoints live on a separate host (`all.…`); declared here for the registry/docs. */
export const BIYING_ALL_BASE_URL = "https://all.biyingapi.com";
/** Vendor path prefix of the historical-kline endpoint (the licence is appended per request). */
export const BIYING_DAILY_PATH = "/hsstock/history";
export const BIYING_DAILY_URL = `${BIYING_BASE_URL}${BIYING_DAILY_PATH}`;
/** BSE bars live on a separate vendor path than the SH/SZ ones. */
export const BIYING_BSE_DAILY_PATH = "/bj/history";
export const BIYING_BSE_DAILY_URL = `${BIYING_BASE_URL}${BIYING_BSE_DAILY_PATH}`;
export const BIYING_DAILY_ENDPOINT_ID = "cn.equity.daily_biying";

/**
 * Caller-side window cap: the docx documents no explicit hard limit, but an
 * unbounded `st`/`et` fetch ("all history") is refused here and a ten-year
 * window keeps the payload bounded. Matches `cn.equity.daily_fuyao` so a
 * capability caller sees the same parameter contract.
 */
export const BIYING_MAX_WINDOW_MS = Math.floor(10 * 365.25 * 24 * 60 * 60 * 1_000);

/** Vendor records one day in 手 (lots); the platform stores 股 (shares). */
export const BIYING_DAILY_VOLUME_MULTIPLIER = 100;

/**
 * Quote `v` is 万手 (10_000 lots = 1_000_000 股), **not** the 手 the vendor docx
 * table claims. Verified live on 2026-12-06 for 600519.SH: `v = 5.75` while
 * `cje = 8_658_151_399` 元 at ≈1506 元 ≈ 5.75 million 股 (and Fuyao's snapshot
 * for the same session reported 5_751_546 股). Re-verify if the vendor corrects
 * its documentation.
 */
export const BIYING_QUOTE_VOLUME_MULTIPLIER = 1_000_000;

const DAY_MS = 86_400_000;
/** Asia/Shanghai is UTC+8 all year (no DST). */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const MIN_DEFAULT_WINDOW_DAYS = 30;

/** `YYYY-MM-DD` → Asia/Shanghai midnight in ms since epoch (the vendor's grid). */
export function shanghaiMidnight(isoDate: string): number {
  const text = isoDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const utc = match
    ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : Number.NaN;
  if (!match || Number.isNaN(utc) || new Date(utc).toISOString().slice(0, 10) !== text) {
    throw new Error(`"${isoDate}" is not a valid trading date (expected YYYY-MM-DD)`);
  }
  return utc - SHANGHAI_OFFSET_MS;
}

/** Asia/Shanghai calendar date of an instant (`YYYY-MM-DD`). */
export function shanghaiDateOf(ms: number): string {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/** Asia/Shanghai midnight of the day containing `ms`. */
export function shanghaiDayOf(ms: number): number {
  return Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

/** Platform `YYYY-MM-DD` → the vendor's compact `YYYYMMDD` request date. */
export function toBiyingDate(isoDate: string): string {
  const ms = shanghaiMidnight(isoDate);
  return shanghaiDateOf(ms).replaceAll("-", "");
}

/** Platform symbol (`600519`, `600519.SH`) → vendor `code.market` (`600519.SH`). */
export function toBiyingCode(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(value)) return value;
  if (!/^\d{6}$/.test(value)) {
    throw new Error(`Cannot map "${symbol}" to a Biying code; expected "600519.SH" or "600519".`);
  }
  const exchange = exchangeOf(value);
  if (exchange === "BJ") {
    throw new Error(
      `Biying serves Beijing listings on a different path (/bj/history); "${symbol}" is not wired yet.`,
    );
  }
  if (exchange === undefined) {
    throw new Error(`Cannot infer the exchange for A-share code "${value}".`);
  }
  return `${value}.${exchange}`;
}

/** Vendor `code.market` → platform symbol; `undefined` for anything else. */
export function fromBiyingCode(value: string): string | undefined {
  const text = value.trim().toUpperCase();
  return /^\d{6}\.(SH|SZ|BJ)$/.test(text) ? text : undefined;
}

/**
 * Recover the symbol from the request URL (`…/{600519.SH}/d/f/{licence}`).
 *
 * The daily/quote payloads carry no symbol, so this is the only honest source
 * (mirrors the Fuyao daily endpoint). A transport that does not expose `url`
 * yields `undefined` and the symbol field is omitted.
 */
export function biyingSymbolFromResponseUrl(fetchResponse: FetchResponseLike): string | undefined {
  const url = (fetchResponse as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    for (const segment of new URL(url).pathname.split("/")) {
      const symbol = fromBiyingCode(segment);
      if (symbol !== undefined) return symbol;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Vendor error codes (observed + documented by the docx text) → human meanings.
 * Kept as data so the mapping below stays readable.
 */
const BIYING_ERROR_MEANINGS: Readonly<Record<number, string>> = {
  400: "请求参数不合法",
  401: "未提供/无法识别的 licence",
  403: "licence 无权限访问该接口",
  404: "Licence证书不存在（licence 无效或路由不存在）",
  429: "请求频率超限",
  500: "服务端异常",
  502: "上游异常",
  503: "服务暂不可用",
};

/**
 * Map a Biying body-level `code` onto the closed `DatasourceError` set.
 *
 * - `400` → `invalid_params`: caller-fixable request problem, never retried;
 * - `401/403/404` → `upstream_blocked`: credential/licence refusal. The closed
 *   set has no `no_credentials` member and another source may serve the call;
 * - `429` → `rate_limited`;
 * - `5xx` → `network_error` (upstream-side, may recover; the host governor owns
 *   pacing, this layer never retries);
 * - anything else → `decode_error`.
 *
 * The vendor echoes the offending licence back in a 404 body; the message never
 * includes `licence` (or the raw body) so a secret cannot leak through a log.
 */
export function biyingBusinessError(
  code: number,
  message: string | undefined,
  endpointId: string,
): DatasourceError {
  const meaning = BIYING_ERROR_MEANINGS[code] ?? "未知错误";
  const text =
    `Endpoint "${endpointId}" was rejected by Biying with code ${code} (${meaning})` +
    `${message === undefined ? "" : `: ${message}`}.`;
  if (code === 400 || code === 422) return new DatasourceError("invalid_params", text);
  if (code === 401 || code === 403 || code === 404) {
    return new DatasourceError("upstream_blocked", `${text} No licence is echoed in this message.`);
  }
  if (code === 429) return new DatasourceError("rate_limited", text);
  if (code >= 500 && code < 600) return new DatasourceError("network_error", text);
  return new DatasourceError("decode_error", text);
}

/**
 * Throw a classified error when a 200-OK body is actually the vendor's error
 * object (`{ code, message, reason? }`). Successful payloads are arrays, so an
 * object is either this error shape or a decode failure the caller must see.
 */
export function assertNoBiyingEnvelopeError(
  record: Record<string, unknown>,
  endpointId: string,
): void {
  const code = toFiniteNumber(record.code);
  if (code === undefined || !Number.isInteger(code) || code === 0 || code === 200) return;
  throw biyingBusinessError(code, toTrimmedString(record.message), endpointId);
}

/** Options accepted by the Biying endpoint factories (tests inject `apiKey`). */
export interface BiyingCredentialOptions {
  /** Explicit key (tests / a caller that manages secrets itself). */
  apiKey?: string;
  /** Env source when `apiKey` is not given; pass `{}` to simulate a missing key. */
  env?: VendorEnv;
}

/** Resolver returning the current key, or `undefined` when none is configured. */
export type BiyingKeyResolver = () => string | undefined;

function trimKey(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Build a credential resolver.
 *
 * The built-in instances are created while the package is imported, before
 * `loadRootEnv()` has read `.epoch/secret.json`; they therefore fall back to
 * reading the process env on every request. Injected `apiKey`/`env` values stay
 * deterministic (a test env of `{}` really means "no key").
 */
export function createBiyingKeyResolver(options: BiyingCredentialOptions = {}): BiyingKeyResolver {
  const captured =
    trimKey(options.apiKey) ??
    (options.env === undefined ? undefined : trimKey(options.env[BY_API_KEY_ENV]));
  const lateBind = options.apiKey === undefined && options.env === undefined;
  return () => captured ?? (lateBind ? trimKey(defaultVendorEnv()[BY_API_KEY_ENV]) : undefined);
}

/** Throwing credential gate used by `buildRequest` (no key → no request). */
export function requireBiyingKey(resolve: BiyingKeyResolver, endpointId: string): string {
  const key = resolve();
  if (key === undefined) {
    throw new Error(
      `Endpoint "${endpointId}" needs a Biying licence: set ${BY_API_KEY_ENV} in the environment or .epoch/secret.json. No request was sent.`,
    );
  }
  return key;
}

/** Adjust vocabulary: the platform's `qfq`/`hfq` aliases map onto the vendor's `f`/`b`/`n`. */
const BIYING_ADJUST = {
  forward: "f",
  qfq: "f",
  backward: "b",
  hfq: "b",
  none: "n",
} as const;

export type BiyingAdjust = keyof typeof BIYING_ADJUST;

/** One bar as the daily endpoint returns it (platform `Candle` + `amount`). */
export interface BiyingDailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount?: number;
}

/** `read` output: the bare array plus the symbol recovered from the request URL. */
export interface BiyingDailyBody {
  /** Symbol from `Response.url`; absent under a narrow test double. */
  symbol?: string;
  /** Raw vendor array (validated by `parse`). */
  rows: unknown;
}

const MAX_LIMIT = 500;

const params = z
  .object({
    symbol: z
      .string()
      .regex(
        /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
        'symbol must look like "600519", "600519.SH" or "000001.SZ"',
      ),
    /** Inclusive window start (`YYYY-MM-DD`); omitted derives a window from `limit`. */
    from: z.iso.date().optional(),
    /** Inclusive window end (`YYYY-MM-DD`); omitted means "today (Asia/Shanghai)". */
    to: z.iso.date().optional(),
    /**
     * Vendor `lt`: the latest N rows **inside** the window (verified live, not a
     * post-fetch tail trim). Capped at 500 to stay parameter-compatible with the
     * other `equity.daily.cn` endpoints.
     */
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(120),
    /**
     * `forward` is the vendor's default `f`; `qfq`/`hfq` are accepted as aliases
     * so the endpoint is parameter-compatible with the other daily members.
     */
    adjust: z.enum(["forward", "qfq", "backward", "hfq", "none"]).default("forward"),
  })
  .superRefine((values, context) => {
    if (values.from === undefined || values.to === undefined) return;
    if (values.from > values.to) {
      context.addIssue({
        code: "custom",
        message: "from must be earlier than or equal to to",
        path: ["from"],
      });
      return;
    }
    const span = shanghaiMidnight(values.to) - shanghaiMidnight(values.from);
    if (span > BIYING_MAX_WINDOW_MS) {
      context.addIssue({
        code: "custom",
        message:
          "window must not exceed 10 years (an unbounded Biying window is refused as a parameter error); split the range into smaller windows",
        path: ["to"],
      });
    }
  });

const bar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** Traded volume in 股 (converted from the vendor's 手). */
  volume: z.number().nonnegative(),
  /** Turnover in 元 (CNY); optional because the shared bar shape has no amount. */
  amount: z.number().nonnegative().optional(),
});

const response = z.object({
  /** Recovered from the request URL when the transport exposes it; never invented. */
  symbol: z.string().min(1).optional(),
  bars: z.array(bar),
});

/**
 * Resolve the request window from the caller's `from`/`to`/`limit`.
 *
 * The vendor needs `st`/`et`; the missing side is derived from `limit`
 * (≈5 trading days per 7 calendar days, plus slack for holidays), capped at ten
 * years. Both bounds are Shanghai-midnight aligned.
 */
export function resolveBiyingDailyWindow(
  values: { from?: unknown; to?: unknown; limit?: unknown },
  nowMs: number,
): { fromMs: number; toMs: number } {
  const limit = typeof values.limit === "number" ? values.limit : Number(values.limit ?? 120);
  const derivedDays = Math.max(MIN_DEFAULT_WINDOW_DAYS, Math.ceil((limit * 7) / 5) + 10);
  const todayMs = shanghaiDayOf(nowMs);
  const explicitFrom =
    values.from === undefined ? undefined : shanghaiMidnight(String(values.from));
  const explicitTo = values.to === undefined ? undefined : shanghaiMidnight(String(values.to));
  const toMs =
    explicitTo ?? (explicitFrom !== undefined && explicitFrom > todayMs ? explicitFrom : todayMs);
  const fromMs = explicitFrom ?? toMs - derivedDays * DAY_MS;
  if (fromMs > toMs) {
    throw new Error(
      `from (${shanghaiDateOf(fromMs)}) must not be after to (${shanghaiDateOf(toMs)})`,
    );
  }
  if (toMs - fromMs > BIYING_MAX_WINDOW_MS) {
    throw new Error("window must not exceed 10 years (the Biying endpoint cap)");
  }
  return { fromMs, toMs };
}

/**
 * Accept the vendor's `YYYY-MM-DD` (verified) or its compact `YYYYMMDD` sibling.
 *
 * Exported because the index-history endpoint shares this date vocabulary and
 * must normalise it identically (one definition of "usable vendor date").
 */
export function normaliseBiyingBarDate(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (text === undefined) return undefined;
  const candidate =
    /^\d{4}-\d{2}-\d{2}$/.test(text) && z.iso.date().safeParse(text).success
      ? text
      : /^\d{8}$/.test(text)
        ? `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`
        : undefined;
  return candidate !== undefined && z.iso.date().safeParse(candidate).success
    ? candidate
    : undefined;
}

/**
 * Parse the vendor's bare array (or a `{ symbol?, rows }` wrapper from `read`)
 * into sorted, de-duplicated bars.
 *
 * A row is dropped when its date is unusable, a price is non-numeric or not
 * positive, `high < low`, or the volume is negative. `sf` (停牌) rows are kept:
 * a suspended session is a real bar with volume 0. If every row of a non-empty
 * payload is unusable the call fails as `decode_error`; an empty array is a
 * legitimate empty window.
 */
export function parseBiyingDaily(raw: unknown): {
  symbol?: string;
  bars: BiyingDailyBar[];
} {
  let rows: unknown[];
  let symbol: string | undefined;

  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_DAILY_ENDPOINT_ID} body`);
    symbol = toTrimmedString(body.symbol);
    if (Array.isArray(body.rows)) rows = body.rows;
    else if (Array.isArray(body.data)) rows = body.data;
    else {
      assertNoBiyingEnvelopeError(body, BIYING_DAILY_ENDPOINT_ID);
      const nested = asRecord(body.rows);
      if (nested !== undefined) assertNoBiyingEnvelopeError(nested, BIYING_DAILY_ENDPOINT_ID);
      throw new Error(
        `${BIYING_DAILY_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  const items = expectArray(rows, `${BIYING_DAILY_ENDPOINT_ID} bars`);
  const byDate = new Map<string, BiyingDailyBar>();
  let skipped = 0;

  for (const item of items) {
    const row = asRecord(item);
    if (row === undefined) {
      skipped += 1;
      continue;
    }
    const date = normaliseBiyingBarDate(row.t);
    if (date === undefined) {
      skipped += 1;
      continue;
    }
    const prices = ["o", "h", "l", "c"].map((field) => toFiniteNumber(row[field]));
    if (prices.some((value) => value === undefined)) {
      skipped += 1;
      continue;
    }
    const [open, high, low, close] = prices as [number, number, number, number];
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || high < low) {
      skipped += 1;
      continue;
    }
    const lots = toFiniteNumber(row.v);
    if (lots === undefined || lots < 0) {
      skipped += 1;
      continue;
    }
    const turnover = toFiniteNumber(row.a);
    byDate.set(date, {
      date,
      open,
      high,
      low,
      close,
      volume: Math.round(lots * BIYING_DAILY_VOLUME_MULTIPLIER),
      ...(turnover === undefined || turnover < 0 ? {} : { amount: turnover }),
    });
  }

  if (byDate.size === 0 && items.length > 0) {
    throw new Error(
      `${BIYING_DAILY_ENDPOINT_ID} returned ${items.length} historical rows but none were usable (${skipped} skipped)`,
    );
  }

  const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
  return {
    ...(symbol === undefined ? {} : { symbol }),
    bars,
  };
}

async function readBiyingDaily(fetchResponse: FetchResponseLike): Promise<BiyingDailyBody> {
  const rows = await fetchResponse.json();
  const symbol = biyingSymbolFromResponseUrl(fetchResponse);
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(rows);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_DAILY_ENDPOINT_ID);
  return symbol === undefined ? { rows } : { symbol, rows };
}

export interface CreateBiyingDailyEndpointOptions extends BiyingCredentialOptions {
  /** Injectable clock used to derive a default window; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Build the Biying daily endpoint.
 *
 * `tier` stays `probation`: the vendor is the intended main source, but only a
 * handful of live probes back it so far. Missing credentials are a
 * *configuration* problem handled by the vendor's `requiresEnv` exclusion at
 * capability resolution and by `buildRequest` throwing `invalid_request` for a
 * direct call — never by an import-time tier flip, because the key arrives
 * after module import.
 */
export function createBiyingDailyEndpoint(
  options: CreateBiyingDailyEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: BIYING_DAILY_ENDPOINT_ID,
    title: "个股日线（必盈数据 history，前复权）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_DAILY_URL,
    params,
    sampleParams: { symbol: "600519.SH", from: "2026-01-05", to: "2026-01-10", limit: 5 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 300,
    authRequired: true,
    tier: "probation",
    // A spare pointing at the existing chain does not reorder resolution:
    // `cn.equity.daily_tx` is already referenced by the other daily endpoints.
    fallbacks: ["cn.equity.daily_tx"],
    capability: "equity.daily.cn",
    vendor: "biying",
    notes:
      "必盈数据历史分时（licence 在 URL 路径：/hsstock/history/{code}.{market}/d/{fq}/{licence}，不在 header；任何日志/错误都不得回显 URL）。" +
      "level=d；fq：f=前复权（默认，qfq 别名）/b=后复权（hfq 别名）/n=不复权；分钟级只能 n；北交所走单独路径 /bj/history/{code}/d/{fq}/{licence}（已接入）。" +
      "st/et=YYYYMMDD 闭区间；不传则上游返回全部历史，本端点始终发送有界窗口，窗口 >10 年按参数错误拒绝（厂商文档未给上限，属平台保守上限）。" +
      "lt=窗口内最新 N 条（实测 lt=2 返回窗口最后 2 个交易日，升序），上限 500 与其它日线源对齐。" +
      "响应是裸 JSON 数组（非信封）[{a,c,h,l,o,pc,sf,t,v}]：v 单位手，×100 归一化为股；a 映射 amount（元）；t 已是 YYYY-MM-DD。" +
      "坏行（日期不可用/价格非正/high<low/成交量负）丢弃，同日去重后者胜出，全坏才 decode_error；空数组=合法空窗口。" +
      "licence 无效实测 HTTP 404 + {code:404,message:'Licence证书不存在'}（由 executeEndpoint 归为 http_error，httpStatus=404，404 已是可降级）；若厂商改为 200+{code} 则 parse 按 401/403/404→upstream_blocked、400→invalid_params、429→rate_limited、5xx→network_error 映射。" +
      "链路优先级（2026-12-09 起）：必盈是唯一付费源，产品默认排在最前（preferred bucket = [biying, fuyao]），tier 仍是 probation 只表示证据等级；VENDOR_PRIORITY 可改写顺序。host 侧串行 500ms、日预算 5000。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_DAILY_ENDPOINT_ID);
      const { fromMs, toMs } = resolveBiyingDailyWindow(values, now());
      const fq = BIYING_ADJUST[values.adjust as keyof typeof BIYING_ADJUST];
      const code = toBiyingCode(String(values.symbol));
      const query = new URLSearchParams({
        st: shanghaiDateOf(fromMs).replaceAll("-", ""),
        et: shanghaiDateOf(toMs).replaceAll("-", ""),
      });
      // `lt` trims to the newest N *inside the window*. When the caller pinned a
      // window it wants the whole window, so `lt` is only sent for the tail mode.
      if (values.from === undefined) query.set("lt", String(values.limit));
      const base = code.endsWith(".BJ") ? BIYING_BSE_DAILY_URL : BIYING_DAILY_URL;
      const suffix = code.endsWith(".BJ") ? `/${code.replace(".BJ", "")}` : `/${code}`;
      return {
        url: `${base}${suffix}/d/${fq}/${key}?${query.toString()}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingDaily,
    parse: parseBiyingDaily,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingDailyEndpoint: EndpointDefinition = createBiyingDailyEndpoint();
