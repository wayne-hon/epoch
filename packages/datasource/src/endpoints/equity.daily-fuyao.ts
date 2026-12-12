import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { DatasourceError } from "../errors";
import type { FetchResponseLike } from "../transport";
import { defaultVendorEnv, FUYAO_API_KEY_ENV, type VendorEnv } from "../vendors";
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
 * Daily OHLCV bars from Fuyao (同花顺) `GET /api/a-share/prices/historical`.
 *
 * Contract (verified against the official API docs / reference client):
 * - one `thscode` per request (`600519.SH`), `interval=1d` is the only interval
 *   the single-symbol historical endpoint currently serves;
 * - `start`/`end` are **millisecond** Unix timestamps on the Asia/Shanghai
 *   trading-day grid (midnight `+08:00`); `end - start` wider than ten years is
 *   rejected by the vendor with business code `1003`;
 * - `adjust` is `forward` (default) / `none` / `backward`; forward is the same
 *   qfq view the platform's existing `cn.equity.daily*` sources use, but the
 *   vendor re-bases history on its own schedule, so a few cents of difference
 *   against already-ingested qfq bars is expected (never splice the two blindly);
 * - the envelope is HTTP 200 + `{ code, message, request_id?, data }`; a
 *   non-zero `code` is a business error, not an HTTP error. `data.item[]` rows
 *   carry `date_ms`, `open_price`, `high_price`, `low_price`, `close_price`,
 *   `volume` (股) and `turnover` (元).
 *
 * Normalised shape: `{ symbol?, bars: [{ date, open, high, low, close, volume,
 * amount? }] }` — deliberately the same bar shape as the other
 * `equity.daily.cn` endpoints, plus the vendor's turnover as `amount` (元). The
 * platform `Candle` has no `amount` field, so consumers that only need OHLCV can
 * ignore it.
 *
 * Credentials: the key is captured at construction when one is injected
 * (`createFuyaoDailyEndpoint({ apiKey })` or `{ env }`); the built-in instance
 * additionally re-reads `process.env.FUYAO_API_KEY` at request time, because
 * `.epoch/secret.json` is loaded by `loadRootEnv()` *after* package imports.
 * Without a key `buildRequest` throws before any transport call, and capability
 * resolution already excludes the vendor (`requiresEnv`).
 */

export const FUYAO_BASE_URL = "https://fuyao.aicubes.cn";
export const FUYAO_DAILY_URL = `${FUYAO_BASE_URL}/api/a-share/prices/historical`;
export const FUYAO_DAILY_ENDPOINT_ID = "cn.equity.daily_fuyao";

/** The vendor rejects a window wider than ten years (business code 1003). */
export const FUYAO_MAX_WINDOW_MS = Math.floor(10 * 365.25 * 24 * 60 * 60 * 1000);

const DAY_MS = 86_400_000;
/** Asia/Shanghai is UTC+8 all year (no DST). */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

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

/** Platform symbol (`600519`, `000001.SZ`) → Fuyao `thscode` (`600519.SH`). */
export function toFuyaoThscode(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(value)) return value;
  if (!/^\d{6}$/.test(value)) {
    throw new Error(`Cannot map "${symbol}" to a Fuyao thscode; expected "600519.SH" or "600519".`);
  }
  const exchange = exchangeOf(value);
  if (exchange === undefined) {
    throw new Error(`Cannot infer the exchange for A-share code "${value}".`);
  }
  return `${value}.${exchange}`;
}

/** Fuyao `thscode` → platform symbol; `undefined` for an unsupported code. */
export function fromFuyaoThscode(thscode: string): string | undefined {
  const value = thscode.trim().toUpperCase();
  return /^\d{6}\.(SH|SZ|BJ)$/.test(value) ? value : undefined;
}

/**
 * Vendor business codes → human meanings (docs/api/README.md of the official
 * reference repository). Kept as data so the mapping below stays readable.
 */
const FUYAO_ERROR_MEANINGS: Readonly<Record<number, string>> = {
  1001: "缺少必填参数",
  1002: "参数格式无效",
  1003: "参数超出范围",
  1004: "参数冲突",
  2001: "未认证（X-api-key 缺失或格式错误）",
  2003: "无权限或 Key 无效",
  2004: "当前凭据未获该能力授权",
  3001: "标的不存在",
  3002: "数据尚未准备",
  3004: "目标类型不支持该能力",
  4001: "限流",
  5001: "服务端异常",
  5002: "上游异常",
  5003: "上游异常",
};

/**
 * Map a Fuyao business `code` onto the closed `DatasourceError` set.
 *
 * - `1xxx` → `invalid_params`: caller-fixable request problems, never retried;
 * - `2xxx` → `upstream_blocked`: credential/permission refusal (not retryable
 *   here; a spare source on another host is a legitimate fallback);
 * - `3001/3002/3004` → `decode_error`: the closed code set has no `no_data`
 *   member, and these mean "this vendor has no usable data for the target".
 *   `decode_error` keeps the fallback chain alive (a spare source may know the
 *   symbol) while the message names the vendor's own meaning;
 * - `4001` → `rate_limited`: the vendor's explicit throttle (HTTP 429 is
 *   already classified the same way by `executeEndpoint`);
 * - `5xxx` (and unlisted `4xxx`) → `network_error`: upstream-side failure that
 *   may recover, degradable so another source can serve the call. This layer
 *   never retries; pacing belongs to the host governor.
 */
export function fuyaoBusinessError(
  code: number,
  message: string | undefined,
  endpointId: string,
  requestId?: string,
): DatasourceError {
  const meaning = FUYAO_ERROR_MEANINGS[code] ?? "未知业务错误";
  const text =
    `Endpoint "${endpointId}" was rejected by Fuyao with business code ${code} (${meaning})` +
    `${message === undefined ? "" : `: ${message}`}` +
    `${requestId === undefined ? "" : ` [request_id ${requestId}]`}.`;
  if (code >= 1_000 && code < 2_000) return new DatasourceError("invalid_params", text);
  if (code >= 2_000 && code < 3_000) return new DatasourceError("upstream_blocked", text);
  if (code >= 3_000 && code < 4_000) return new DatasourceError("decode_error", text);
  if (code === 4_001) return new DatasourceError("rate_limited", text);
  if (code >= 4_000 && code < 6_000) return new DatasourceError("network_error", text);
  return new DatasourceError("decode_error", text);
}

/**
 * Unwrap the Fuyao envelope and return its `data` object, or throw the mapped
 * `DatasourceError` for a non-zero business code.
 */
export function parseFuyaoEnvelope(raw: unknown, endpointId: string): Record<string, unknown> {
  const envelope = expectRecord(raw, `${endpointId} response envelope`);
  const code = toFiniteNumber(envelope.code);
  if (code === undefined || !Number.isInteger(code)) {
    throw new Error(`${endpointId} response is missing its integer "code"`);
  }
  if (code !== 0) {
    throw fuyaoBusinessError(
      code,
      toTrimmedString(envelope.message),
      endpointId,
      toTrimmedString(envelope.request_id),
    );
  }
  const data = asRecord(envelope.data);
  if (data === undefined) {
    throw new Error(`${endpointId} returned code 0 without a "data" object`);
  }
  return data;
}

/** Options accepted by the Fuyao endpoint factories (tests inject `apiKey`). */
export interface FuyaoCredentialOptions {
  /** Explicit key (tests / a caller that manages secrets itself). */
  apiKey?: string;
  /** Env source when `apiKey` is not given; pass `{}` to simulate a missing key. */
  env?: VendorEnv;
}

/** Resolver returning the current key, or `undefined` when none is configured. */
export type FuyaoKeyResolver = () => string | undefined;

function trimKey(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Build a credential resolver.
 *
 * The built-in instances are created while the package is imported, which is
 * before `loadRootEnv()` has read `.epoch/secret.json`; they therefore fall
 * back to reading the process env on every request. Injected `apiKey`/`env`
 * values stay deterministic (a test env of `{}` really means "no key").
 */
export function createFuyaoKeyResolver(options: FuyaoCredentialOptions = {}): FuyaoKeyResolver {
  const captured =
    trimKey(options.apiKey) ??
    (options.env === undefined ? undefined : trimKey(options.env[FUYAO_API_KEY_ENV]));
  const lateBind = options.apiKey === undefined && options.env === undefined;
  return () => captured ?? (lateBind ? trimKey(defaultVendorEnv()[FUYAO_API_KEY_ENV]) : undefined);
}

/** Throwing credential gate used by `buildRequest` (no key → no request). */
export function requireFuyaoKey(resolve: FuyaoKeyResolver, endpointId: string): string {
  const key = resolve();
  if (key === undefined) {
    throw new Error(
      `Endpoint "${endpointId}" needs a Fuyao API key: set ${FUYAO_API_KEY_ENV} in the environment or .epoch/secret.json. No request was sent.`,
    );
  }
  return key;
}

/** Adjust vocabulary: the platform's `qfq`/`hfq` aliases map onto the vendor's. */
const FUYAO_ADJUST = {
  forward: "forward",
  qfq: "forward",
  backward: "backward",
  hfq: "backward",
  none: "none",
} as const;

export type FuyaoAdjust = keyof typeof FUYAO_ADJUST;

/** One bar as the daily endpoint returns it (platform `Candle` + `amount`). */
export interface FuyaoDailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount?: number;
}

/** `read` output: the envelope plus the symbol recovered from the request URL. */
export interface FuyaoHistoricalBody {
  /** `thscode` from `Response.url`; absent under a narrow test double. */
  symbol?: string;
  envelope: unknown;
}

const MAX_LIMIT = 500;
/** Bars inferred from a calendar window when the caller supplies no explicit range. */
const MIN_DEFAULT_WINDOW_DAYS = 30;

const params = z
  .object({
    symbol: z
      .string()
      .regex(
        /^\d{6}(?:\.(?:SH|SZ|BJ))?$/,
        'symbol must look like "600519", "600519.SH" or "000001.SZ"',
      ),
    /** Inclusive window start (`YYYY-MM-DD`); omitted derives a window from `limit`. */
    from: z.iso.date().optional(),
    /** Inclusive window end (`YYYY-MM-DD`); omitted means "today (Asia/Shanghai)". */
    to: z.iso.date().optional(),
    /**
     * Tail cap, matching `cn.equity.daily`'s parameter so capability callers can
     * switch vendors without a parameter change. The Fuyao window is the real
     * filter; `limit` only trims the tail after the window is fetched.
     */
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(120),
    /**
     * `forward` is the vendor's default and the platform's qfq view; `qfq`/`hfq`
     * are accepted as aliases so the endpoint is parameter-compatible with the
     * other `equity.daily.cn` members.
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
    if (span > FUYAO_MAX_WINDOW_MS) {
      context.addIssue({
        code: "custom",
        message:
          "window must not exceed 10 years (the Fuyao historical limit); split the range into smaller windows",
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
 * The vendor needs `start`/`end`; the missing side is derived from `limit`
 * (≈5 trading days per 7 calendar days, plus slack for holidays), capped at
 * ten years. Both bounds are Shanghai-midnight aligned because `date_ms` is.
 */
export function resolveFuyaoDailyWindow(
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
  if (toMs - fromMs > FUYAO_MAX_WINDOW_MS) {
    throw new Error("window must not exceed 10 years (the Fuyao historical limit)");
  }
  return { fromMs, toMs };
}

/** `Response.url` is not part of the narrow transport contract; cast to read it. */
function thscodeFromResponseUrl(fetchResponse: FetchResponseLike): string | undefined {
  const url = (fetchResponse as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    const thscode = new URL(url).searchParams.get("thscode");
    if (thscode === null) return undefined;
    return fromFuyaoThscode(thscode);
  } catch {
    return undefined;
  }
}

async function readFuyaoHistorical(fetchResponse: FetchResponseLike): Promise<FuyaoHistoricalBody> {
  const envelope = await fetchResponse.json();
  const symbol = thscodeFromResponseUrl(fetchResponse);
  return symbol === undefined ? { envelope } : { symbol, envelope };
}

/**
 * Parse `{ symbol?, envelope }` into `{ symbol?, bars }`.
 *
 * Rows are the vendor's `PriceBarItem` objects. A row with a non-numeric field,
 * a non-positive price, `high < low`, a bad `date_ms` or a duplicate trading
 * date is dropped rather than poisoning the series; if every row of a non-empty
 * payload is unusable the call fails as `decode_error` (via `executeEndpoint`).
 */
export function parseFuyaoHistorical(raw: unknown): {
  symbol?: string;
  bars: FuyaoDailyBar[];
} {
  const body = expectRecord(raw, `${FUYAO_DAILY_ENDPOINT_ID} body`);
  const data = parseFuyaoEnvelope(body.envelope, FUYAO_DAILY_ENDPOINT_ID);
  const items = expectArray(data.item, `${FUYAO_DAILY_ENDPOINT_ID} .data.item`);

  const byDate = new Map<string, FuyaoDailyBar>();
  let skipped = 0;
  for (const item of items) {
    const row = asRecord(item);
    if (row === undefined) {
      skipped += 1;
      continue;
    }
    const dateMs = toFiniteNumber(row.date_ms);
    if (dateMs === undefined || !Number.isSafeInteger(dateMs)) {
      skipped += 1;
      continue;
    }
    const date = shanghaiDateOf(dateMs);
    if (!z.iso.date().safeParse(date).success) {
      skipped += 1;
      continue;
    }
    const prices = ["open_price", "high_price", "low_price", "close_price"].map((field) =>
      toFiniteNumber(row[field]),
    );
    if (prices.some((value) => value === undefined)) {
      skipped += 1;
      continue;
    }
    const [open, high, low, close] = prices as [number, number, number, number];
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || high < low) {
      skipped += 1;
      continue;
    }
    const rawVolume = toFiniteNumber(row.volume);
    if (rawVolume !== undefined && rawVolume < 0) {
      skipped += 1;
      continue;
    }
    const volume = rawVolume === undefined ? 0 : Math.round(rawVolume);
    const turnover = toFiniteNumber(row.turnover);
    byDate.set(date, {
      date,
      open,
      high,
      low,
      close,
      volume,
      ...(turnover === undefined || turnover < 0 ? {} : { amount: turnover }),
    });
  }

  if (byDate.size === 0 && items.length > 0) {
    throw new Error(
      `${FUYAO_DAILY_ENDPOINT_ID} returned ${items.length} historical rows but none were usable (${skipped} skipped)`,
    );
  }

  const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
  const symbol = toTrimmedString(body.symbol);
  return symbol === undefined ? { bars } : { symbol, bars };
}

export interface CreateFuyaoDailyEndpointOptions extends FuyaoCredentialOptions {
  /** Injectable clock used to derive a default window; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Build the Fuyao daily endpoint.
 *
 * `tier` stays `probation` (one measured probe, not a repeated sweep). Missing
 * credentials are a *configuration* problem, handled by the vendor's
 * `requiresEnv` exclusion at capability resolution and by `buildRequest`
 * throwing `invalid_request` for a direct call — never by an import-time tier
 * flip, because the key arrives after module import.
 */
export function createFuyaoDailyEndpoint(
  options: CreateFuyaoDailyEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createFuyaoKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: FUYAO_DAILY_ENDPOINT_ID,
    title: "个股日线（同花顺 Fuyao historical，前复权）",
    category: "equity",
    provider: "fuyao",
    sourceUrl: FUYAO_DAILY_URL,
    params,
    sampleParams: { symbol: "600519.SH", from: "2026-01-05", to: "2026-01-10", limit: 5 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 300,
    authRequired: true,
    tier: "probation",
    // Window-capable qfq spare. Declaring a fallback is safe for the capability
    // order: `cn.equity.daily` is already the root the walk starts from, so
    // Fuyao still sits behind Tencent when `VENDOR_PRIORITY` is not set.
    fallbacks: ["cn.equity.daily_tx"],
    capability: "equity.daily.cn",
    vendor: "fuyao",
    notes:
      "同花顺 Fuyao OpenAPI 日线（X-api-key；key 来自 .epoch/secret.json 的 FUYAO_API_KEY）。" +
      "单标的、interval=1d，start/end 为毫秒时间戳且按东八区交易日零点对齐，窗口 ≤10 年（超过返回 code=1003，参数校验提前拒绝）；adjust=forward 默认（qfq 别名），none/backward（hfq 别名）可选。" +
      "volume 单位股、turnover 映射为 amount（元）；date_ms → 交易日 ISO 日期（东八区）。" +
      "复权基准由同花顺维护，与已入库腾讯/东财 qfq 可能相差几个最小价位，跨源拼接前看 usedId/vendor。" +
      "业务错误走 HTTP 200 + code：1xxx→invalid_params、2xxx→upstream_blocked、3xxx→decode_error、4001→rate_limited、5xxx→network_error。" +
      "链路优先级：与必盈同属产品默认 preferred bucket（[biying, fuyao]），必盈缺席时由它领先；tier 提升仍以 probe/pin 为准。",
    buildRequest: (values) => {
      const key = requireFuyaoKey(resolveKey, FUYAO_DAILY_ENDPOINT_ID);
      const { fromMs, toMs } = resolveFuyaoDailyWindow(values, now());
      const adjust = FUYAO_ADJUST[values.adjust as keyof typeof FUYAO_ADJUST];
      const query = new URLSearchParams({
        thscode: toFuyaoThscode(String(values.symbol)),
        interval: "1d",
        start: String(fromMs),
        end: String(toMs),
        adjust,
      });
      return {
        url: `${FUYAO_DAILY_URL}?${query.toString()}`,
        headers: {
          "X-api-key": key,
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readFuyaoHistorical,
    parse: parseFuyaoHistorical,
  });
}

/**
 * Parse a raw daily response without the `read` wrapper (headers/symbol not
 * needed). Exported for tests and for callers that cache the envelope.
 */
export function parseFuyaoHistoricalEnvelope(raw: unknown): {
  symbol?: string;
  bars: FuyaoDailyBar[];
} {
  return parseFuyaoHistorical({ envelope: raw });
}

/** Built-in instance, configured from the process environment at request time. */
export const fuyaoDailyEndpoint: EndpointDefinition = createFuyaoDailyEndpoint();
