import { z } from "zod";
import { defineEndpoint } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  expectArray,
  expectRecord,
  fromVendorSymbol,
  sinaSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Intraday minute bars (5/15/30/60 分钟) from Sina's `CN_MarketDataService`
 * `getKLineData` — the same feed as `cn.equity.kline_sina`, only with the
 * `scale` set to a minute period instead of `240` (daily).
 *
 * Request: `…/CN_MarketDataService.getKLineData?symbol=sh600519&scale=5&ma=no&datalen=N`.
 * Reply is a bare JSON array `[{ day, open, high, low, close, volume, amount }]`
 * with every value a numeric **string**; `day` is the bar's end clock in
 * exchange local time (`2026-12-03 10:15:00`). `volume` is **股** (shares) —
 * verified live on 2026-12-04: the 5m bars of 2026-12-03 sum to 2,983,443
 * 股, exactly the day volume reported by `cn.quote.sina` — and `amount` is 元.
 *
 * **`datalen` is the only look-back control and 1000 is accepted** (measured
 * 2026-12-04: `datalen=1000` returned exactly 1000 bars covering 2026-11-05 →
 * 2026-12-03). At 48 five-minute bars per A-share session that is ≈20.8 trading
 * days; 15m ≈41 days, 30m ≈83, 60m ≈166 (4 bars/day). The platform cap is
 * therefore `limit <= 1000`, and the API default is 240 (=5 sessions of 5m).
 *
 * Series normalisation: `day` becomes an ISO datetime with the exchange offset
 * (`2026-12-03T10:15:00+08:00`), values become numbers, bad rows are dropped
 * (counted in `skipped`), duplicate clocks collapse to the later row, and the
 * series is sorted ascending. An empty array is a valid "no bars" answer;
 * `null` (unknown symbol / no history) is a `decode_error`.
 *
 * Neither `symbol` nor `interval` is present in the body: both are recovered
 * from the request URL (`Response.url` on a real fetch), and a transport double
 * without `url` therefore fails with `decode_error` rather than guessing the
 * interval.
 */

const SINA_MINUTE_URL =
  "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData";
const SINA_REFERER = "https://finance.sina.com.cn/";
/** `datalen` cap measured on 2026-12-04 (1000 bars ≈ 145KB at 5m). */
const MAX_LIMIT = 1_000;

/** Platform interval ids; the key is what callers send, the value is `scale`. */
const SCALE_BY_INTERVAL = { "5m": 5, "15m": 15, "30m": 30, "60m": 60 } as const;
type MinuteInterval = keyof typeof SCALE_BY_INTERVAL;
const INTERVAL_BY_SCALE = new Map<number, MinuteInterval>(
  Object.entries(SCALE_BY_INTERVAL).map(([interval, scale]): [number, MinuteInterval] => [
    scale,
    interval as MinuteInterval,
  ]),
);

const params = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ))?$/, 'symbol must look like "600519", "600519.SH" or "000001.SZ"'),
  interval: z.enum(["5m", "15m", "30m", "60m"]).default("5m"),
  /** Tail length requested as `datalen`; 1000 is the measured upstream cap. */
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(240),
});

const bar = z.object({
  /** Bar end clock as ISO-8601 with the +08:00 exchange offset. */
  time: z.iso.datetime({ offset: true }),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** Bar volume in 股 (shares); Sina already reports shares. */
  volume: z.number().nonnegative(),
  /** Bar turnover in 元; absent when the vendor cell is missing. */
  amount: z.number().nonnegative().optional(),
});
export type MinuteBar = z.infer<typeof bar>;

export const minuteBarsResponseSchema = z.object({
  /** Recovered from the request URL; never invented. */
  symbol: z.string().min(1).optional(),
  interval: z.enum(["5m", "15m", "30m", "60m"]),
  bars: z.array(bar),
  /** Rows dropped by the parser (bad cells, duplicate clocks counted once). */
  skipped: z.number().int().nonnegative().optional(),
});
export type MinuteBars = z.infer<typeof minuteBarsResponseSchema>;

/** `read` output: vendor rows plus the URL-derived symbol/interval. */
interface SinaMinuteBody {
  rows: unknown;
  symbol?: string;
  interval?: MinuteInterval;
}

/** Query parameter of a fake/real request URL; `undefined` when unreadable. */
function queryParam(response: FetchResponseLike, name: string): string | undefined {
  const url = (response as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).searchParams.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `2026-12-03 10:15:00` → `2026-12-03T10:15:00+08:00`. */
function toExchangeIso(day: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(day);
  if (!match) return undefined;
  const date = match[1];
  const clock = match[2];
  if (date === undefined || clock === undefined) return undefined;
  if (!z.iso.date().safeParse(date).success) return undefined;
  return `${date}T${clock}:00+08:00`;
}

export const equityMinuteBarsEndpoint = defineEndpoint({
  id: "cn.equity.minute_bars",
  title: "个股分钟 K 线（新浪 getKLineData，5/15/30/60 分钟）",
  category: "equity",
  provider: "sina",
  sourceUrl: SINA_MINUTE_URL,
  params,
  sampleParams: { symbol: "600519.SH", interval: "5m", limit: 48 },
  response: minuteBarsResponseSchema,
  rateLimitClass: "none",
  cacheTtlSec: 30,
  authRequired: false,
  tier: "certified",
  notes:
    "新浪 getKLineData 分钟线（scale=5/15/30/60，ma=no，需 Referer finance.sina.com.cn）：**不复权**（与 cn.equity.kline_sina 同一 feed，无复权参数），跨除权日不可与日线前复权序列直接拼接。**volume 单位股**（实测 600519 2026-12-03 五档 5m 量合计 2,983,443 股 = 当日总量；amount 元），不同于腾讯的「手」。time 由 `day`（K 线结束时刻）转成带 +08:00 的 ISO；按 time 升序去重，坏行丢弃并计入 skipped，全坏才 decode_error；`[]` → bars: []（无历史/停牌），`null` → decode_error。**datalen 上限实测 1000**（2026-12-04 datalen=1000 返回 1000 根，覆盖 2026-11-05..2026-12-03）；可回看天数：5m≈20.8 个交易日（48 根/日）、15m≈41、30m≈83、60m≈166（4 根/日）。body 不含 symbol/interval，均从请求 URL 回读（真实 Response.url；测试替身需带 url，否则 decode_error，不臆造周期）。缓存 30s。**实测（2026-12-04）**：datalen=1000 返回恰好 1000 根（144,625 bytes、226ms，首根 2026-11-05 10:15、末根 2026-12-03 15:00）；探针 sampleParams limit=48 → ok/141ms/48 根。",
  rows: (data) => {
    const payload = data as { bars?: unknown };
    return Array.isArray(payload.bars) ? payload.bars.length : 0;
  },
  buildRequest: (values) => {
    // Defaults here as well: `buildRequest` may be called without the params
    // having been parsed first (documentation/examples), and a `undefined`
    // scale would silently ask the vendor for the wrong period.
    const interval = (values.interval as MinuteInterval | undefined) ?? "5m";
    const limit = values.limit ?? 240;
    const query = new URLSearchParams({
      symbol: sinaSymbol(String(values.symbol)),
      scale: String(SCALE_BY_INTERVAL[interval]),
      ma: "no",
      datalen: String(limit),
    });
    return {
      url: `${SINA_MINUTE_URL}?${query.toString()}`,
      headers: upstreamHeaders(SINA_REFERER),
    };
  },
  read: async (fetchResponse) => {
    const rows = await fetchResponse.json();
    const symbolValue = queryParam(fetchResponse, "symbol");
    const scaleValue = queryParam(fetchResponse, "scale");
    const scale = scaleValue === undefined ? Number.NaN : Number(scaleValue);
    const interval = INTERVAL_BY_SCALE.get(scale);
    const symbol = symbolValue === undefined ? undefined : fromVendorSymbol(symbolValue);
    return {
      rows,
      ...(symbol === undefined ? {} : { symbol }),
      ...(interval === undefined ? {} : { interval }),
    } satisfies SinaMinuteBody;
  },
  parse: (raw) => {
    const body = expectRecord(raw, "sina minute body");
    const rowsRaw = body.rows;
    if (rowsRaw === null || rowsRaw === undefined) {
      throw new Error(
        "sina minute kline returned null (unknown symbol or no history for the window)",
      );
    }
    const rows = expectArray(rowsRaw, "sina minute rows");
    const interval = body.interval;
    if (interval !== "5m" && interval !== "15m" && interval !== "30m" && interval !== "60m") {
      throw new Error(
        "sina minute kline response URL does not expose a supported scale (5/15/30/60)",
      );
    }

    const byTime = new Map<string, MinuteBar>();
    let skipped = 0;
    for (const row of rows) {
      const record = expectRecord(row, "sina minute row");
      const day = toTrimmedString(record.day);
      const time = day === undefined ? undefined : toExchangeIso(day);
      const numbers = ["open", "high", "low", "close", "volume"].map((field) =>
        toFiniteNumber(record[field]),
      );
      if (time === undefined || numbers.some((value) => value === undefined)) {
        skipped += 1;
        continue;
      }
      const [open, high, low, close, volume] = numbers as [number, number, number, number, number];
      if (open <= 0 || close <= 0 || high <= 0 || low <= 0 || high < low || volume < 0) {
        skipped += 1;
        continue;
      }
      const amount = toFiniteNumber(record.amount);
      byTime.set(time, {
        time,
        open,
        high,
        low,
        close,
        // Sina already reports shares; `Math.round` only removes float noise.
        volume: Math.max(0, Math.round(volume)),
        ...(amount === undefined || amount < 0 ? {} : { amount }),
      });
    }

    if (byTime.size === 0 && rows.length > 0) {
      throw new Error(
        `sina minute kline returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    const symbol = body.symbol;
    const bars = [...byTime.values()].sort((left, right) => left.time.localeCompare(right.time));
    return {
      ...(typeof symbol === "string" ? { symbol } : {}),
      interval,
      bars,
      ...(skipped === 0 ? {} : { skipped }),
    };
  },
});
