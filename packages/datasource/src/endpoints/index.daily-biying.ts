import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  BIYING_MAX_WINDOW_MS,
  type BiyingCredentialOptions,
  biyingSymbolFromResponseUrl,
  createBiyingKeyResolver,
  normaliseBiyingBarDate,
  requireBiyingKey,
  resolveBiyingDailyWindow,
  shanghaiDateOf,
  shanghaiMidnight,
} from "./equity.daily-biying";
import {
  asRecord,
  expectArray,
  expectRecord,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * Index daily history from Biying (必盈数据)
 * `GET /hsindex/history/{code}.{market}/d/{licence}?st&et&lt`.
 *
 * Contract (official docx plus live probe 2026-12-06; see
 * `docs/subsystems/biying.md`):
 * - the **licence travels in the path**, so a request URL is a secret; nothing
 *   in this layer logs one and errors never echo the key;
 * - index codes are ambiguous without an exchange (000300 is an SSE-published
 *   CSI index while 399001 is SZSE), so `symbol` must carry `.SH`/`.SZ`; a bare
 *   six-digit code is refused rather than guessed (same rule as
 *   `cn.index.quote.tencent`);
 * - `level` is fixed to `d`, and there is no adjustment segment: indices are
 *   not adjusted;
 * - `st`/`et` are `YYYYMMDD` inclusive and `lt` caps the rows inside the window.
 *   Omitting both dates returns the whole history, so the endpoint always sends
 *   a bounded window derived from `limit` (and refuses a window wider than ten
 *   years as a platform cap, matching `cn.equity.daily_biying`);
 * - the body is a **bare JSON array** (no envelope), same field vocabulary as
 *   the equity history: `{ a: 成交额(元), c: 收盘, h: 最高, l: 最低, o: 开盘,
 *   pc: 前收, sf: 停牌标志(指数恒 0), t: "YYYY-MM-DD", v: 成交量 }`;
 * - **`v` is in 手, ×100 → 股**, confirmed live on 2026-12-06 for 000300.SH:
 *   2026-11-30 printed `v=273_424_267`, `a=703_119_399_465` 元. `a/(v×100)`
 *   ≈ 25.71 元/share, the plausible turnover-weighted average price of the
 *   CSI 300 constituents; `a/v` would be 2,571 元/share, which no A-share
 *   basket has. The same multiplier as the equity history therefore applies.
 *
 * Normalised shape: `{ symbol?, bars: [{ date, open, high, low, close, volume,
 * amount? }] }` — the `equity.daily.cn` bar shape (a `Candle` array plus the
 * vendor turnover) so one consumer can read stock and index history alike.
 * `volume` is 股, `amount` is 元; `symbol` is recovered from the request URL
 * when the transport exposes it (the payload carries none) and omitted
 * otherwise rather than invented.
 *
 * `tier: "probation"` like the other Biying endpoints. No `fallbacks`: no other
 * registered source serves `index.daily.cn` today, and a fallback must not be
 * invented.
 */

export const BIYING_INDEX_HISTORY_PATH = "/hsindex/history";
export const BIYING_INDEX_HISTORY_URL = `${BIYING_BASE_URL}${BIYING_INDEX_HISTORY_PATH}`;
export const BIYING_INDEX_DAILY_ENDPOINT_ID = "cn.index.daily_biying";
/** Vendor records index volume in 手 (lots); the platform stores 股 (shares). */
export const BIYING_INDEX_VOLUME_MULTIPLIER = 100;

const MAX_LIMIT = 500;

const params = z
  .object({
    symbol: z
      .string()
      .regex(
        /^\d{6}\.(?:SH|SZ)$/i,
        'index symbols need an exchange: "000300.SH" or "399001.SZ" (a bare code is ambiguous)',
      ),
    /** Inclusive window start (`YYYY-MM-DD`); omitted derives a window from `limit`. */
    from: z.iso.date().optional(),
    /** Inclusive window end (`YYYY-MM-DD`); omitted means "today (Asia/Shanghai)". */
    to: z.iso.date().optional(),
    /** Vendor `lt`: the latest N rows inside the window; capped at 500 like the equity daily source. */
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(120),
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
export type BiyingIndexDailyBar = z.infer<typeof bar>;

const response = z.object({
  /** Recovered from the request URL when the transport exposes it; never invented. */
  symbol: z.string().min(1).optional(),
  bars: z.array(bar),
});
export type BiyingIndexDaily = z.infer<typeof response>;

/** `read` output: the bare vendor array plus the URL-derived symbol. */
export interface BiyingIndexDailyBody {
  rows: unknown;
  symbol?: string;
}

/**
 * Platform index symbol → vendor `code.market`.
 *
 * Requires an explicit exchange: index codes such as 000300 (SSE) and 399001
 * (SZSE) share the six-digit shape, so a bare code cannot be resolved honestly.
 */
export function toBiyingIndexCode(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  const suffixed = /^(\d{6})\.(SH|SZ)$/.exec(value);
  if (suffixed !== null) return `${suffixed[1]}.${suffixed[2]}`;
  if (/^\d{6}\.BJ$/.test(value)) {
    throw new Error(
      `Biying serves Beijing listings on different (/bj/*) paths; index "${symbol}" is not wired yet.`,
    );
  }
  if (/^\d{6}$/.test(value)) {
    throw new Error(
      `Cannot map bare index code "${symbol}": index codes need an exchange suffix ("000300.SH" or "399001.SZ").`,
    );
  }
  throw new Error(`Cannot map "${symbol}" to a Biying index code; expected "000300.SH".`);
}

/**
 * Parse the vendor's bare array (or a `{ symbol?, rows }` wrapper from `read`)
 * into sorted, de-duplicated index bars.
 *
 * A row is dropped when its date is unusable, a price is non-numeric or not
 * positive, `high < low`, or the volume is negative. If every row of a
 * non-empty payload is unusable the call fails as `decode_error`; an empty array
 * is a legitimate empty window.
 */
export function parseBiyingIndexDaily(raw: unknown): BiyingIndexDaily {
  let rows: unknown[];
  let symbol: string | undefined;

  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_INDEX_DAILY_ENDPOINT_ID} body`);
    symbol = toTrimmedString(body.symbol);
    if (Array.isArray(body.rows)) rows = body.rows;
    else if (Array.isArray(body.data)) rows = body.data;
    else {
      assertNoBiyingEnvelopeError(body, BIYING_INDEX_DAILY_ENDPOINT_ID);
      const nested = asRecord(body.rows);
      if (nested !== undefined) {
        assertNoBiyingEnvelopeError(nested, BIYING_INDEX_DAILY_ENDPOINT_ID);
      }
      throw new Error(
        `${BIYING_INDEX_DAILY_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  const items = expectArray(rows, `${BIYING_INDEX_DAILY_ENDPOINT_ID} bars`);
  const byDate = new Map<string, BiyingIndexDailyBar>();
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
      volume: Math.round(lots * BIYING_INDEX_VOLUME_MULTIPLIER),
      ...(turnover === undefined || turnover < 0 ? {} : { amount: turnover }),
    });
  }

  if (byDate.size === 0 && items.length > 0) {
    throw new Error(
      `${BIYING_INDEX_DAILY_ENDPOINT_ID} returned ${items.length} index rows but none were usable (${skipped} skipped)`,
    );
  }

  const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
  return {
    ...(symbol === undefined ? {} : { symbol }),
    bars,
  };
}

async function readBiyingIndexDaily(
  fetchResponse: FetchResponseLike,
): Promise<BiyingIndexDailyBody> {
  const rows = await fetchResponse.json();
  const symbol = biyingSymbolFromResponseUrl(fetchResponse);
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(rows);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_INDEX_DAILY_ENDPOINT_ID);
  return symbol === undefined ? { rows } : { symbol, rows };
}

export interface CreateBiyingIndexDailyEndpointOptions extends BiyingCredentialOptions {
  /** Injectable clock used to derive a default window; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Build the Biying index daily endpoint.
 *
 * `tier` stays `probation`: the vendor is the intended long-term main source,
 * but this new path has one live probe so far. A missing licence is handled by
 * the vendor's `requiresEnv` exclusion at capability resolution and by
 * `buildRequest` throwing `invalid_request` for a direct call.
 */
export function createBiyingIndexDailyEndpoint(
  options: CreateBiyingIndexDailyEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: BIYING_INDEX_DAILY_ENDPOINT_ID,
    title: "指数日线（必盈数据 hsindex/history）",
    category: "index",
    provider: "biying",
    sourceUrl: BIYING_INDEX_HISTORY_URL,
    params,
    sampleParams: { symbol: "000300.SH", from: "2026-01-05", to: "2026-01-10", limit: 5 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 300,
    authRequired: true,
    tier: "probation",
    capability: "index.daily.cn",
    vendor: "biying",
    notes:
      "必盈数据指数日线（licence 在 URL 路径：/hsindex/history/{code}.{market}/d/{licence}，不在 header；任何日志/错误都不得回显 URL）。" +
      "指数无复权段（路径只有 d）；symbol 必须带交易所（000300.SH / 399001.SZ）：000300 与 399001 分属沪/深，裸 6 位不猜；.BJ 走厂商 /bj/* 路径，未接入。" +
      "st/et=YYYYMMDD 闭区间，lt=窗口内最新 N 条；不传 st/et 会返回全部历史，本端点始终发有界窗口（由 limit 推导），窗口 >10 年按平台侧参数错误拒绝；limit 上限 500。" +
      "响应是裸 JSON 数组 [{a,c,h,l,o,pc,sf,t,v}]，字段与个股 history 相同。" +
      "**v 单位手 → ×100 为股**（2026-12-06 实测 000300.SH 2026-11-30：v=273,424,267、a=703,119,399,465 元；a/(v×100)≈25.71 元/股为成分股加权均价合理量级，而 a/v≈2571 元/股不合理）。a→amount（元）；t→date（兼容 YYYYMMDD）。" +
      "坏行丢弃并同日去重（后者胜出），空数组=合法空窗口，全坏才 decode_error；响应无 symbol，从 Response.url 回填（无 URL 时省略，不猜）。" +
      "capability=index.daily.cn；tier=probation；缓存 300s；不带 fallbacks（当前无第二个指数日线源，不臆造备胎）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_INDEX_DAILY_ENDPOINT_ID);
      const { fromMs, toMs } = resolveBiyingDailyWindow(values, now());
      const query = new URLSearchParams({
        st: shanghaiDateOf(fromMs).replaceAll("-", ""),
        et: shanghaiDateOf(toMs).replaceAll("-", ""),
        lt: String(values.limit),
      });
      return {
        url: `${BIYING_INDEX_HISTORY_URL}/${toBiyingIndexCode(String(values.symbol))}/d/${key}?${query.toString()}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingIndexDaily,
    parse: parseBiyingIndexDaily,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingIndexDailyEndpoint: EndpointDefinition = createBiyingIndexDailyEndpoint();
