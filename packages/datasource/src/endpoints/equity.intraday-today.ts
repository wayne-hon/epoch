import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  eastmoneySecid,
  expectArray,
  expectRecord,
  sanitiseAveragePrice,
  toExchangeSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Today's intraday minute series from Eastmoney `push2his` `trends2/get`.
 *
 * Request: `…/api/qt/stock/trends2/get?secid=1.600519&fields1=…&fields2=…&ndays=1&iscr=0`.
 *
 * **Column order is decided by `fields2` and was confirmed against the live feed
 * (2026-12-04), not guessed** — `f51,…,f58` map to:
 *
 * | cell | field     | meaning                                    | unit   |
 * | ---- | --------- | ------------------------------------------ | ------ |
 * | 0    | f51       | minute stamp `YYYY-MM-DD HH:MM`            | —      |
 * | 1    | f52       | open of that minute                        | 元     |
 * | 2    | f53       | close of that minute (= the plotted price) | 元     |
 * | 3    | f54       | high                                       | 元     |
 * | 4    | f55       | low                                        | 元     |
 * | 5    | f56       | volume of that minute                      | **手** |
 * | 6    | f57       | amount of that minute                      | 元     |
 * | 7    | f58       | running VWAP (均价) at that minute         | 元     |
 *
 * Rows are comma-separated **strings**, one per minute; `data.preClose` carries
 * the previous close and `data.name` the security name. The feed is a *session
 * replay*: after the close it keeps returning the last session, which is what
 * makes it usable outside market hours, but it is never a historical archive
 * (use `cn.equity.minute_bars` for older days).
 *
 * Normalisation contract:
 * - `time` keeps only `HH:MM` (the vendor stamp carries the date too; only the
 *   first valid row's date is kept as `date`);
 * - volume is converted 手 → 股 (×100) so the whole platform speaks shares;
 * - rows outside the continuous-auction sessions (09:30–11:30, 13:00–15:00) —
 *   e.g. a 09:25 call-auction print or a 15:06 after-hours row — are skipped,
 *   as are non-numeric / zero-price rows; every skip is counted in `skipped`
 *   instead of failing the whole payload ("one bad row must not poison the
 *   series");
 * - rows are de-duplicated by minute (last occurrence wins) and sorted
 *   ascending; nothing usable (all rows bad) is a `decode_error` so the caller
 *   can fall back instead of drawing an empty chart.
 *
 * `rateLimitClass: eastmoney_push2` reuses the existing host governor/breaker:
 * push2/push2his bans the egress IP after a burst, so this endpoint is
 * serialised and cooled down. `fallbacks` points at the Tencent minute feed
 * (`cn.equity.intraday_today_tx`), which serves the same normalised shape.
 */

const EM_TRENDS_URL = "https://push2his.eastmoney.com/api/qt/stock/trends2/get";
const EM_REFERER = "https://quote.eastmoney.com/";
/** `fields2` order is fixed by the request; confirmed live (see file header). */
const FIELDS2 = "f51,f52,f53,f54,f55,f56,f57,f58";
const FIELDS1 = "f1,f2,f3,f4,f5,f6,f7,f8";
/** `HH:MM` inside the two continuous-auction sessions (minutes since midnight). */
const MORNING_OPEN = 9 * 60 + 30; // 09:30
const MORNING_CLOSE = 11 * 60 + 30; // 11:30
const AFTERNOON_OPEN = 13 * 60; // 13:00
const AFTERNOON_CLOSE = 15 * 60; // 15:00
const CLOCK = /^(\d{2}):(\d{2})$/;

const params = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ))?$/, 'symbol must look like "600519", "600519.SH" or "000001.SZ"'),
});

export const intradayPointSchema = z.object({
  /** Session clock, `HH:MM` (exchange local time). */
  time: z.string().regex(/^\d{2}:\d{2}$/),
  /** Close of that minute; the price line of the intraday chart. */
  price: z.number().positive(),
  /** Running VWAP (均价线); absent when the vendor did not print one. */
  avgPrice: z.number().positive().optional(),
  /** Volume of that minute in 股 (shares), converted from the vendor's 手. */
  volume: z.number().nonnegative(),
  /** Turnover of that minute in 元; absent when the vendor cell is unusable. */
  amount: z.number().nonnegative().optional(),
});
export type IntradayPoint = z.infer<typeof intradayPointSchema>;

export const intradayTodayResponseSchema = z.object({
  /** Platform symbol (`600519.SH`). */
  symbol: z.string().min(1),
  /** Vendor security name (best effort; the API may not surface it). */
  name: z.string().min(1).optional(),
  /** Trading day of the series (`YYYY-MM-DD`, exchange local). */
  date: z.iso.date(),
  /** Previous close, the reference line of the intraday chart. */
  prevClose: z.number().positive().optional(),
  /** Minute points, ascending by `time`. */
  points: z.array(intradayPointSchema),
  /** Rows dropped by the parser (bad cells, auction/after-hours rows). */
  skipped: z.number().int().nonnegative().optional(),
});
export type IntradayToday = z.infer<typeof intradayTodayResponseSchema>;

/** Same shape for the Tencent spare; kept in the shared file so both agree. */
export const intradayTodayTxResponseSchema = intradayTodayResponseSchema;

/** True for `HH:MM` inside the continuous sessions (auction rows return false). */
function inTradingSession(time: string): boolean {
  const match = CLOCK.exec(time);
  if (!match) return false;
  const hours = match[1];
  const minutesText = match[2];
  if (hours === undefined || minutesText === undefined) return false;
  const minutes = Number(hours) * 60 + Number(minutesText);
  return (
    (minutes >= MORNING_OPEN && minutes <= MORNING_CLOSE) ||
    (minutes >= AFTERNOON_OPEN && minutes <= AFTERNOON_CLOSE)
  );
}

/** Round to `decimals` places, only to strip binary-float noise. */
function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/* The VWAP scale guard lives in `./shared` because the Tencent fallback needs
 * the same correction (it prints 成交额 in 万元 for some boards, which lands the
 * average a factor of 100 off). Re-exported here so existing imports and the
 * regression test keep working. */
export { sanitiseAveragePrice } from "./shared";

export const equityIntradayTodayEndpoint = defineEndpoint({
  id: "cn.equity.intraday_today",
  title: "个股今日分时（东财 trends2）",
  category: "equity",
  provider: "eastmoney",
  sourceUrl: EM_TRENDS_URL,
  params,
  sampleParams: { symbol: "600519.SH" },
  response: intradayTodayResponseSchema,
  rateLimitClass: "eastmoney_push2",
  cacheTtlSec: 5,
  authRequired: false,
  tier: "probation",
  fallbacks: ["cn.equity.intraday_today_tx"],
  notes:
    "东财 push2his trends2（ndays=1）：**列序由 fields2 决定，已按 2026-12-04 真实响应逐列确认**（f51 时间、f52 开、f53 收=图中价格、f54 高、f55 低、f56 量、f57 额、f58 均价）。归一化：time 只保留 HH:MM（上游带日期，date 取首行日期）；volume 手→股（×100，A 股统一口径）；amount 元；avgPrice=上游 f58 运行均价。**集合竞价/盘后行会被丢弃**（只保留 09:30–11:30、13:00–15:00），坏行/零价/非数值行丢弃并计入 skipped，不因一行失败整包；按 time 升序去重；全部不可用 → decode_error（触发 fallback）。**只回放最近一个交易日**（收盘后仍是当日），不是历史分时；多日/历史分钟用 cn.equity.minute_bars。rateLimitClass=eastmoney_push2 复用 host 限速+熔断（东财曾多次按 IP 封禁）。**实测（2026-12-04）**：02:02 直连 2 次均 200（约 203ms、18,280 bytes、241 点），02:09 探针 1 次即 network_error（fetch failed，143ms）——典型间歇性 WAF 封禁，故声明 **probation**（runnable 但未认证）而不是 blocked：host 熔断在连续 3 次失败后打开并直接快失败，配合 fallbacks 由腾讯兜底，业务侧不应把它当稳定主源。fallbacks → cn.equity.intraday_today_tx（腾讯分时）。",
  rows: (data) => {
    const payload = data as { points?: unknown };
    return Array.isArray(payload.points) ? payload.points.length : 0;
  },
  buildRequest: (values) => {
    const query = new URLSearchParams({
      secid: eastmoneySecid(String(values.symbol)),
      fields1: FIELDS1,
      fields2: FIELDS2,
      ndays: "1",
      iscr: "0",
    });
    return {
      url: `${EM_TRENDS_URL}?${query.toString()}`,
      headers: upstreamHeaders(EM_REFERER),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "eastmoney trends");
    if (root.data === null || root.data === undefined) {
      throw new Error("eastmoney trends returned no data (unknown or delisted symbol)");
    }
    const data = expectRecord(root.data, "eastmoney trends .data");
    const code = toTrimmedString(data.code);
    if (!code) throw new Error("eastmoney trends .data is missing code");
    const rows = expectArray(data.trends, "eastmoney trends .data.trends");

    const byTime = new Map<string, IntradayPoint>();
    let skipped = 0;
    let date: string | undefined;

    for (const row of rows) {
      if (typeof row !== "string") {
        skipped += 1;
        continue;
      }
      const cells = row.split(",");
      if (cells.length < 8) {
        skipped += 1;
        continue;
      }
      // The stamp is `YYYY-MM-DD HH:MM`; the time is reduced to HH:MM and the
      // date is taken from row one only (a stray row from another day is not
      // part of "today's" series).
      const stamp = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(cells[0] ?? "");
      if (!stamp) {
        skipped += 1;
        continue;
      }
      const rowDate = stamp[1];
      const time = stamp[2];
      if (rowDate === undefined || time === undefined) {
        skipped += 1;
        continue;
      }
      if (date === undefined) {
        if (!z.iso.date().safeParse(rowDate).success) {
          skipped += 1;
          continue;
        }
        date = rowDate;
      }
      if (rowDate !== date || !inTradingSession(time)) {
        skipped += 1;
        continue;
      }
      const price = toFiniteNumber(cells[2]);
      const volumeLots = toFiniteNumber(cells[5]);
      const amount = toFiniteNumber(cells[6]);
      const avgPrice = sanitiseAveragePrice(toFiniteNumber(cells[7]), price);
      if (price === undefined || price <= 0 || volumeLots === undefined || volumeLots < 0) {
        skipped += 1;
        continue;
      }
      byTime.set(time, {
        time,
        price,
        ...(avgPrice === undefined || avgPrice <= 0 ? {} : { avgPrice }),
        // 手 → 股: the A-share convention everywhere else in the platform.
        volume: Math.max(0, Math.round(volumeLots * 100)),
        ...(amount === undefined || amount < 0 ? {} : { amount: roundTo(amount, 2) }),
      });
    }

    if (date === undefined || byTime.size === 0) {
      throw new Error(
        `eastmoney trends returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    const name = toTrimmedString(data.name);
    const preClose = toFiniteNumber(data.preClose);
    const points = [...byTime.values()].sort((left, right) => left.time.localeCompare(right.time));
    return {
      symbol: toExchangeSymbol(code),
      ...(name === undefined ? {} : { name }),
      date,
      ...(preClose === undefined || preClose <= 0 ? {} : { prevClose: preClose }),
      points,
      ...(skipped === 0 ? {} : { skipped }),
    } satisfies IntradayToday;
  },
});
