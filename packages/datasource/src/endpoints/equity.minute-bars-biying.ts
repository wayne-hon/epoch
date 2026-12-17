import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_DAILY_URL,
  type BiyingCredentialOptions,
  biyingHistoryPath,
  biyingSymbolFromResponseUrl,
  createBiyingKeyResolver,
  requireBiyingKey,
  shanghaiDateOf,
  shanghaiDayOf,
  shanghaiMidnight,
  toBiyingCode,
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
 * Intraday minute bars from Biying (必盈数据)
 * `GET /hsstock/history/{code}.{market}/{level}/n/{licence}?st&et&lt`.
 *
 * Contract (official docx plus live probes; see `docs/subsystems/biying.md`):
 * - the **licence travels in the path**, so a request URL is a secret: nothing
 *   here logs a URL and errors never echo the key;
 * - the vendor path is the same history endpoint as the daily bars, but the
 *   period (`level`) is a minute number (`5`/`15`/`30`/`60`) and the adjustment
 *   segment is **fixed to `n`**: the docx states minute data has no adjusted
 *   variant ("分钟级无除权数据，对应的参数为 n");
 * - `st`/`et` are `YYYYMMDD` inclusive dates and `lt` caps the rows inside the
 *   window (verified live 2026-12-06: `lt=3` on a 20261201–20261206 window
 *   returned the last three 5m bars of 2026-12-04, ascending). Omitting both
 *   dates would return the whole history, so this endpoint always sends a
 *   bounded window derived from `limit` (and refuses a window wider than two
 *   years as a platform-side conservative cap);
 * - the body is a **bare JSON array** (no envelope), one object per bar:
 *   `{ a: 成交额(元), c: 收盘, h: 最高, l: 最低, o: 开盘, pc: 前收, sf: 停牌,
 *   t: "YYYY-MM-DD HH:mm:ss", v: 成交量(手) }`. `v` is in **手** and is
 *   converted ×100 to the platform's 股 (verified live: 2026-12-04 14:50 5m bar
 *   `v=2610`, `a=394_756_563` 元 ⇒ `a/(v×100)` ≈ 1512.48, inside the bar's
 *   1511.01–1513.85 range; treating `v` as 股 would give an absurd 151k 元/share);
 * - `t` is the bar clock in exchange-local time (bar end for these feeds);
 *   it becomes an ISO-8601 string with the `+08:00` offset. The payload carries
 *   neither the symbol nor the interval, so both are recovered from
 *   `Response.url` — a transport that cannot expose the URL yields a
 *   `decode_error` rather than guessing the period.
 *
 * Normalised shape: `{ symbol?, interval, bars: [{ time, open, high, low,
 * close, volume, amount? }], skipped? }` — the same contract as
 * `cn.equity.minute_bars` (Sina), so `equity.minute_bars.cn` callers can switch
 * vendor without touching their code. `volume` is 股, `amount` is 元.
 *
 * Credentials: the key is captured at construction when injected (tests), and
 * the built-in instance re-reads `process.env.BY_API_KEY` at request time
 * because `.epoch/secret.json` is loaded after package imports. Without a key
 * `buildRequest` throws before any transport call; capability resolution already
 * excludes the vendor (`requiresEnv`).
 *
 * The endpoint declares `fallbacks: ["cn.equity.minute_bars"]`: the Sina minute
 * feed is the spare tyre, which also makes Biying the preferred member of the
 * `equity.minute_bars.cn` chain while the source stays `probation`. Without a
 * licence the fallback is simply the primary, i.e. the default order is
 * unchanged on an unconfigured install.
 */

export const BIYING_MINUTE_BARS_ENDPOINT_ID = "cn.equity.minute_bars_biying";
export const BIYING_MINUTE_BARS_URL = `${BIYING_DAILY_URL}`;
/** Vendor minute period → request path segment. */
export const BIYING_MINUTE_LEVELS = { "5m": 5, "15m": 15, "30m": 30, "60m": 60 } as const;
export type BiyingMinuteInterval = keyof typeof BIYING_MINUTE_LEVELS;
/** Vendor records minute volume in 手 (lots); the platform stores 股 (shares). */
export const BIYING_MINUTE_VOLUME_MULTIPLIER = 100;
/**
 * Platform-side window cap for minute history (the docx gives no explicit
 * limit): two years of bars is already far more than any UI chart needs and
 * keeps one request from scanning a decade of minute data.
 */
export const BIYING_MINUTE_MAX_WINDOW_MS = Math.floor(2 * 365.25 * 24 * 60 * 60 * 1_000);

const DAY_MS = 86_400_000;
const MAX_LIMIT = 1_000;
const DEFAULT_LIMIT = 240;
const MIN_DEFAULT_WINDOW_DAYS = 10;
/** Bars per A-share session: 5m 48, 15m 16, 30m 8, 60m 4. */
const BARS_PER_SESSION: Readonly<Record<BiyingMinuteInterval, number>> = {
  "5m": 48,
  "15m": 16,
  "30m": 8,
  "60m": 4,
};
const INTERVAL_BY_LEVEL = new Map<number, BiyingMinuteInterval>(
  Object.entries(BIYING_MINUTE_LEVELS).map(([interval, level]): [number, BiyingMinuteInterval] => [
    level,
    interval as BiyingMinuteInterval,
  ]),
);

const INTERVALS = ["5m", "15m", "30m", "60m"] as const;

const params = z
  .object({
    symbol: z
      .string()
      .regex(
        /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
        'symbol must look like "600519", "600519.SH" or "000001.SZ"',
      ),
    interval: z.enum(INTERVALS).default("5m"),
    /** Inclusive window start (`YYYY-MM-DD`); omitted derives a window from `limit`. */
    from: z.iso.date().optional(),
    /** Inclusive window end (`YYYY-MM-DD`); omitted means "today (Asia/Shanghai)". */
    to: z.iso.date().optional(),
    /**
     * Vendor `lt`: the latest N rows **inside** the window (verified live; not a
     * post-fetch tail trim). Capped at 1000 so one request stays small.
     */
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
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
    if (span > BIYING_MINUTE_MAX_WINDOW_MS) {
      context.addIssue({
        code: "custom",
        message:
          "minute window must not exceed 2 years (a platform-side cap; split the range into smaller windows)",
        path: ["to"],
      });
    }
  });

const bar = z.object({
  /** Bar clock as ISO-8601 with the +08:00 exchange offset. */
  time: z.iso.datetime({ offset: true }),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** Bar volume in 股 (converted from the vendor's 手). */
  volume: z.number().nonnegative(),
  /** Bar turnover in 元; absent when the vendor cell is missing. */
  amount: z.number().nonnegative().optional(),
});
export type BiyingMinuteBar = z.infer<typeof bar>;

const response = z.object({
  /** Recovered from the request URL when the transport exposes it; never invented. */
  symbol: z.string().min(1).optional(),
  interval: z.enum(INTERVALS),
  bars: z.array(bar),
  /** Rows dropped by the parser (bad cells; duplicate clocks collapse silently). */
  skipped: z.number().int().nonnegative().optional(),
});
export type BiyingMinuteBars = z.infer<typeof response>;

/** `read` output: the vendor rows plus the URL-derived symbol/interval. */
export interface BiyingMinuteBody {
  /** Raw vendor array (validated by `parse`). */
  rows: unknown;
  symbol?: string;
  interval?: BiyingMinuteInterval;
}

function isMinuteInterval(value: unknown): value is BiyingMinuteInterval {
  return typeof value === "string" && (INTERVALS as readonly string[]).includes(value);
}

/**
 * Interval recovered from the request URL (`…/{code}.{market}/{level}/n/{key}`):
 * the vendor's level is the path segment immediately before the fixed `n`.
 */
export function biyingMinuteIntervalFromResponseUrl(
  fetchResponse: FetchResponseLike,
): BiyingMinuteInterval | undefined {
  const url = (fetchResponse as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    const segments = new URL(url).pathname.split("/");
    for (let index = 0; index < segments.length; index += 1) {
      if (segments[index] !== "n" || index === 0) continue;
      const level = Number(segments[index - 1]);
      return Number.isFinite(level) ? INTERVAL_BY_LEVEL.get(level) : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the request window from the caller's `from`/`to`/`limit`.
 *
 * The vendor needs `st`/`et`; the missing side is derived from `limit` and the
 * bar density of the interval (48/16/8/4 bars per session), with slack for
 * weekends and holidays. Both bounds are Shanghai-midnight aligned.
 */
export function resolveBiyingMinuteWindow(
  values: { from?: unknown; to?: unknown; limit?: unknown; interval?: unknown },
  nowMs: number,
): { fromMs: number; toMs: number } {
  const interval = isMinuteInterval(values.interval) ? values.interval : "5m";
  const limit =
    typeof values.limit === "number" ? values.limit : Number(values.limit ?? DEFAULT_LIMIT);
  const derivedDays = Math.max(
    MIN_DEFAULT_WINDOW_DAYS,
    // Include exchange holidays as well as weekends; lt still caps the result.
    Math.ceil((limit / BARS_PER_SESSION[interval]) * 1.6) + 5,
  );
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
  if (toMs - fromMs > BIYING_MINUTE_MAX_WINDOW_MS) {
    throw new Error("minute window must not exceed 2 years (the platform-side cap)");
  }
  return { fromMs, toMs };
}

/** Vendor clock `2026-12-04 14:50:00` → `2026-12-04T14:50:00+08:00`. */
export function toBiyingExchangeIso(value: unknown): string | undefined {
  const text = toTrimmedString(value);
  if (text === undefined) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(text);
  const date = match?.[1];
  const clock = match?.[2];
  if (date === undefined || clock === undefined) return undefined;
  if (!z.iso.date().safeParse(date).success) return undefined;
  const normalised = clock.length === 5 ? `${clock}:00` : clock;
  return `${date}T${normalised}+08:00`;
}

/**
 * Parse the vendor's bare array (or a `{ symbol?, interval?, rows }` wrapper
 * from `read`) into sorted, de-duplicated minute bars.
 *
 * A row is dropped when its clock is unusable, a price is non-numeric or not
 * positive, `high < low`, or the volume is negative. `sf` (停牌) rows are kept:
 * a suspended bar is a real row with volume 0. If every row of a non-empty
 * payload is unusable the call fails as `decode_error`; an empty array is a
 * legitimate empty window. The interval cannot be recovered from the payload,
 * so a wrapper without one is an error (never guess 5m).
 */
export function parseBiyingMinuteBars(raw: unknown): BiyingMinuteBars {
  let rows: unknown[];
  let symbol: string | undefined;
  let interval: BiyingMinuteInterval | undefined;

  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = expectRecord(raw, `${BIYING_MINUTE_BARS_ENDPOINT_ID} body`);
    symbol = toTrimmedString(body.symbol);
    interval = isMinuteInterval(body.interval) ? body.interval : undefined;
    if (Array.isArray(body.rows)) rows = body.rows;
    else if (Array.isArray(body.data)) rows = body.data;
    else {
      assertNoBiyingEnvelopeError(body, BIYING_MINUTE_BARS_ENDPOINT_ID);
      const nested = asRecord(body.rows);
      if (nested !== undefined) assertNoBiyingEnvelopeError(nested, BIYING_MINUTE_BARS_ENDPOINT_ID);
      throw new Error(
        `${BIYING_MINUTE_BARS_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  if (interval === undefined) {
    throw new Error(
      `${BIYING_MINUTE_BARS_ENDPOINT_ID} response URL does not expose a supported level (5/15/30/60)`,
    );
  }

  const items = expectArray(rows, `${BIYING_MINUTE_BARS_ENDPOINT_ID} bars`);
  const byTime = new Map<string, BiyingMinuteBar>();
  let skipped = 0;

  for (const item of items) {
    const row = asRecord(item);
    if (row === undefined) {
      skipped += 1;
      continue;
    }
    const time = toBiyingExchangeIso(row.t);
    if (time === undefined) {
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
    byTime.set(time, {
      time,
      open,
      high,
      low,
      close,
      volume: Math.round(lots * BIYING_MINUTE_VOLUME_MULTIPLIER),
      ...(turnover === undefined || turnover < 0 ? {} : { amount: turnover }),
    });
  }

  if (byTime.size === 0 && items.length > 0) {
    throw new Error(
      `${BIYING_MINUTE_BARS_ENDPOINT_ID} returned ${items.length} minute rows but none were usable (${skipped} skipped)`,
    );
  }

  const bars = [...byTime.values()].sort((left, right) => left.time.localeCompare(right.time));
  return {
    ...(symbol === undefined ? {} : { symbol }),
    interval,
    bars,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

async function readBiyingMinuteBars(fetchResponse: FetchResponseLike): Promise<BiyingMinuteBody> {
  const rows = await fetchResponse.json();
  const symbol = biyingSymbolFromResponseUrl(fetchResponse);
  const interval = biyingMinuteIntervalFromResponseUrl(fetchResponse);
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(rows);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_MINUTE_BARS_ENDPOINT_ID);
  return {
    rows,
    ...(symbol === undefined ? {} : { symbol }),
    ...(interval === undefined ? {} : { interval }),
  };
}

export interface CreateBiyingMinuteBarsEndpointOptions extends BiyingCredentialOptions {
  /** Injectable clock used to derive a default window; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Build the Biying minute-bars endpoint.
 *
 * `tier` stays `probation` (new upstream, one live probe so far) and the
 * declared fallback points at the certified Sina feed, so the capability chain
 * degrades to the previous source on any Biying failure.
 */
export function createBiyingMinuteBarsEndpoint(
  options: CreateBiyingMinuteBarsEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: BIYING_MINUTE_BARS_ENDPOINT_ID,
    title: "个股分钟 K 线（必盈数据 history，5/15/30/60 分钟，不复权）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_MINUTE_BARS_URL,
    params,
    sampleParams: { symbol: "600519.SH", interval: "5m", limit: 10 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 30,
    authRequired: true,
    tier: "probation",
    // The certified Sina feed is the spare tyre: it is also what makes Biying
    // the preferred member of the `equity.minute_bars.cn` chain.
    fallbacks: ["cn.equity.minute_bars"],
    capability: "equity.minute_bars.cn",
    vendor: "biying",
    notes:
      "必盈数据分钟 K 线（licence 在 URL 路径：/hsstock/history/{code}.{market}/{level}/n/{licence}，不在 header；任何日志/错误都不得回显 URL）。" +
      "level=5/15/30/60 对应 5m/15m/30m/60m；分钟级 fq 固定 n（厂商文档：分钟级无除权数据）。" +
      "st/et=YYYYMMDD 闭区间，lt=窗口内最新 N 条（实测 lt=3 返回窗口最后 3 根 5m，升序）；limit 默认 240、上限 1000；不传 st/et 厂商会返回全部历史，本端点始终发有界窗口（由 limit 与周期推导），显式窗口 >2 年按平台侧参数错误拒绝。" +
      "响应是裸 JSON 数组 [{a,c,h,l,o,pc,sf,t,v}]：v 单位**手**，×100 归一化为股（实测 2026-12-04 14:50 5m v=2610、a=394,756,563 → a/(v×100)≈1512.48 落在 1511.01–1513.85 区间）；a 映射 amount（元）；t 为交易所本地 bar 时钟 → 带 +08:00 的 ISO。" +
      "坏行（时钟不可用/价格非正/high<low/成交量负）丢弃并计入 skipped，同一时刻后者胜出；空数组=合法空窗口，全坏才 decode_error。" +
      "body 不含 symbol/interval，均从 Response.url 回读（测试替身无 url 时 decode_error，不猜周期）。" +
      "tier=probation，声明 fallbacks=cn.equity.minute_bars（新浪）：无 BY_API_KEY 时能力链自动回落到新浪，默认行为不变；有密钥时本端点排在 equity.minute_bars.cn 链首。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_MINUTE_BARS_ENDPOINT_ID);
      const interval = isMinuteInterval(values.interval)
        ? values.interval
        : ("5m" as BiyingMinuteInterval);
      const { fromMs, toMs } = resolveBiyingMinuteWindow({ ...values, interval }, now());
      const query = new URLSearchParams({
        st: shanghaiDateOf(fromMs).replaceAll("-", ""),
        et: shanghaiDateOf(toMs).replaceAll("-", ""),
        lt: String(values.limit ?? DEFAULT_LIMIT),
      });
      const code = toBiyingCode(String(values.symbol));
      return {
        url: `${biyingHistoryPath(code)}/${BIYING_MINUTE_LEVELS[interval]}/n/${key}?${query.toString()}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingMinuteBars,
    parse: parseBiyingMinuteBars,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingMinuteBarsEndpoint: EndpointDefinition = createBiyingMinuteBarsEndpoint();
