import { z } from "zod";
import { defineEndpoint } from "../definition";
import { type IntradayPoint, intradayTodayTxResponseSchema } from "./equity.intraday-today";
import {
  asRecord,
  expectArray,
  expectRecord,
  fromVendorSymbol,
  sanitiseAveragePrice,
  tencentSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Today's intraday minute series from Tencent's `appstock/minute/query` feed —
 * the spare tyre behind `cn.equity.intraday_today` while Eastmoney's push2his is
 * WAF-banned, and the reason a single Eastmoney ban must not take the intraday
 * chart down.
 *
 * Request: `…/appstock/app/minute/query?code=sh600519`. Reply:
 *
 * ```text
 * { code: 0, data: { sh600519: {
 *     data: { date: "20261203", data: ["0930 1477.02 163 24075426.00", …] },
 *     qt: { sh600519: ["1", "贵州茅台", "600519", "1485.00", "1481.78", …] } } } }
 * ```
 *
 * Each row is `HHMM price cumVolume cumAmount` — **cumulative** volume (in 手)
 * and turnover (in 元) since the open, confirmed against the live feed
 * (2026-12-04): the last row's `29,837 手` matches Sina's `2,983,443 股` day
 * total for 600519. Per-minute values are therefore deltas of consecutive rows;
 * the running VWAP (均价) is `cumAmount / (cumVolume × 100)` and matches
 * Eastmoney's `f58` to 3 decimals.
 *
 * Traps pinned by the offline tests:
 * - the row list is cumulative, so a non-monotonic cumulative volume is a bad
 *   row and is dropped rather than producing a negative minute volume;
 * - outside 09:30–11:30 / 13:00–15:00 the feed still prints rows (a 09:25
 *   call-auction print and 15:06–15:30 after-hours repeats whose values no
 *   longer move); those are skipped so the series matches the Eastmoney one;
 * - `qt` carries the name (cell 1) and previous close (cell 4); both are
 *   optional and never invented.
 */

const TX_MINUTE_URL = "https://web.ifzq.gtimg.cn/appstock/app/minute/query";
const TX_REFERER = "https://gu.qq.com/";
/** `HHMM` inside the two continuous-auction sessions (minutes since midnight). */
const MORNING_OPEN = 9 * 60 + 30;
const MORNING_CLOSE = 11 * 60 + 30;
const AFTERNOON_OPEN = 13 * 60;
const AFTERNOON_CLOSE = 15 * 60;

const params = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ))?$/, 'symbol must look like "600519", "600519.SH" or "000001.SZ"'),
});

/** True for `HHMM` inside the continuous sessions (call-auction rows return false). */
function inTradingSession(minuteText: string): boolean {
  if (!/^\d{4}$/.test(minuteText)) return false;
  const hours = Number(minuteText.slice(0, 2));
  const minutes = Number(minuteText.slice(2));
  if (hours > 23 || minutes > 59) return false;
  const total = hours * 60 + minutes;
  return (
    (total >= MORNING_OPEN && total <= MORNING_CLOSE) ||
    (total >= AFTERNOON_OPEN && total <= AFTERNOON_CLOSE)
  );
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

interface TencentMinuteRow {
  /** `HH:MM` normalised from the vendor's `HHMM`. */
  time: string;
  price: number;
  /** Cumulative volume in 手 at this minute. */
  cumulativeLots: number;
  /** Cumulative turnover in 元 at this minute. */
  cumulativeAmount: number;
}

export const equityIntradayTodayTxEndpoint = defineEndpoint({
  id: "cn.equity.intraday_today_tx",
  title: "个股今日分时（腾讯 minute/query，备胎）",
  category: "equity",
  provider: "tencent",
  sourceUrl: TX_MINUTE_URL,
  params,
  sampleParams: { symbol: "600519.SH" },
  response: intradayTodayTxResponseSchema,
  rateLimitClass: "none",
  cacheTtlSec: 5,
  authRequired: false,
  tier: "certified",
  notes:
    "腾讯分时备胎（web.ifzq.gtimg.cn/appstock/app/minute/query?code=sh600519，需 Referer gu.qq.com）：行格式 `HHMM 价格 累计量 累计额`，**累计量单位是手、累计额单位是元**（实测 600519 收盘累计 29,837 手 = 2,983,443 股，与新浪日线当日总量一致）；归一化时按相邻行差分得到每分钟量（手×100→股）与额（元），均价=累计额/(累计量×100)，与东财 f58 一致到 3 位小数。**只保留 09:30–11:30 / 13:00–15:00 连续竞价行**：上游会多出 09:25 集合竞价行与 15:06–15:30 盘后固定价格行（15:00 后量额不再变化），统一裁掉，保证与东财口径一致。累计量回退/坏行丢弃并计入 skipped，不因一行失败整包；date 取上游 `data.date`（YYYYMMDD），qt 提供 name/prevClose（缺失则省略）。空 rows / code≠0 / 缺 date → decode_error。作为 cn.equity.intraday_today 的 fallback，归一化形状完全一致；**2026-12-04 探针 ok/182ms/242 点（原始 267 行裁掉 25 行盘后后）**，东财同轮 network_error 时由它兜底。",
  rows: (data) => {
    const payload = data as { points?: unknown };
    return Array.isArray(payload.points) ? payload.points.length : 0;
  },
  buildRequest: (values) => {
    const query = new URLSearchParams({ code: tencentSymbol(String(values.symbol)) });
    return {
      url: `${TX_MINUTE_URL}?${query.toString()}`,
      headers: upstreamHeaders(TX_REFERER),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "tencent minute");
    const status = toFiniteNumber(root.code);
    if (status !== undefined && status !== 0) {
      throw new Error(`tencent minute returned code ${status} (unknown symbol or upstream error)`);
    }
    const payload = expectRecord(root.data, "tencent minute .data");
    const keys = Object.keys(payload);
    if (keys.length === 0) throw new Error("tencent minute .data is empty");

    // The body key is the vendor code (`sh600519`); recover the platform symbol
    // from it instead of echoing the request parameter.
    let vendorKey: string | undefined;
    let symbol: string | undefined;
    let entry: Record<string, unknown> | undefined;
    for (const key of keys) {
      const candidate = fromVendorSymbol(key);
      const record = asRecord(payload[key]);
      if (candidate !== undefined && record !== undefined) {
        vendorKey = key;
        symbol = candidate;
        entry = record;
        break;
      }
    }
    if (symbol === undefined || entry === undefined || vendorKey === undefined) {
      throw new Error(
        `tencent minute returned no usable security entry (keys: ${keys.join(", ")})`,
      );
    }

    const nested = expectRecord(entry.data, `tencent minute ${vendorKey}.data`);
    const rows = expectArray(nested.data, `tencent minute ${vendorKey}.data.data`);
    const dateText = toTrimmedString(nested.date);
    const dateMatch = dateText === undefined ? null : /^(\d{4})(\d{2})(\d{2})$/.exec(dateText);
    if (!dateMatch) throw new Error("tencent minute is missing a usable trading date");
    const date = `${dateMatch[1] ?? ""}-${dateMatch[2] ?? ""}-${dateMatch[3] ?? ""}`;
    if (!z.iso.date().safeParse(date).success) {
      throw new Error(`tencent minute date "${dateText}" is not a calendar date`);
    }

    const parsed: TencentMinuteRow[] = [];
    let skipped = 0;
    for (const row of rows) {
      if (typeof row !== "string") {
        skipped += 1;
        continue;
      }
      const cells = row.trim().split(/\s+/);
      if (cells.length < 4) {
        skipped += 1;
        continue;
      }
      const [minuteText, priceText, volumeText, amountText] = cells as [
        string,
        string,
        string,
        string,
      ];
      if (!inTradingSession(minuteText)) {
        skipped += 1;
        continue;
      }
      const price = toFiniteNumber(priceText);
      const cumulativeLots = toFiniteNumber(volumeText);
      const cumulativeAmount = toFiniteNumber(amountText);
      if (
        price === undefined ||
        price <= 0 ||
        cumulativeLots === undefined ||
        cumulativeLots < 0 ||
        cumulativeAmount === undefined ||
        cumulativeAmount < 0
      ) {
        skipped += 1;
        continue;
      }
      parsed.push({
        time: `${minuteText.slice(0, 2)}:${minuteText.slice(2)}`,
        price,
        cumulativeLots,
        cumulativeAmount,
      });
    }

    parsed.sort((left, right) => left.time.localeCompare(right.time));
    const points: IntradayPoint[] = [];
    let previousLots = 0;
    let previousAmount = 0;
    for (const row of parsed) {
      // Cumulative counters must not go backwards; a decrease means a broken
      // row, so it is dropped instead of poisoning one minute's volume.
      if (row.cumulativeLots < previousLots || row.cumulativeAmount < previousAmount) {
        skipped += 1;
        continue;
      }
      const deltaLots = row.cumulativeLots - previousLots;
      const deltaAmount = row.cumulativeAmount - previousAmount;
      previousLots = row.cumulativeLots;
      previousAmount = row.cumulativeAmount;
      const shares = Math.max(0, Math.round(deltaLots * 100));
      // Running VWAP: cumulative turnover / cumulative shares, only when known.
      // Tencent prints 成交额 in 万元 for some boards, which lands the average a
      // factor of 100 off; the shared guard corrects it or drops it.
      const rawAverage =
        row.cumulativeLots > 0 && row.cumulativeAmount > 0
          ? row.cumulativeAmount / (row.cumulativeLots * 100)
          : undefined;
      const avgPrice = sanitiseAveragePrice(rawAverage, row.price);
      points.push({
        time: row.time,
        price: row.price,
        ...(avgPrice === undefined || avgPrice <= 0 ? {} : { avgPrice }),
        volume: shares,
        ...(deltaAmount < 0 ? {} : { amount: roundTo(deltaAmount, 2) }),
      });
    }

    if (points.length === 0) {
      throw new Error(
        `tencent minute returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    // `qt` carries the name (cell 1) and previous close (cell 4) in a 1-D array.
    // The real feed also ships `v_ff_sh600519: []` (an empty array) under `qt`,
    // so the array is looked up by the security key first and only then by
    // "first non-trivial array" — never by "first array".
    const qt = asRecord(entry.qt);
    const qtById = qt === undefined ? undefined : qt[vendorKey];
    const qtRow =
      qtById !== undefined
        ? qtById
        : qt === undefined
          ? undefined
          : Object.values(qt).find((value) => Array.isArray(value) && value.length >= 5);
    const qtCells = Array.isArray(qtRow) ? (qtRow as unknown[]) : [];
    const name = toTrimmedString(qtCells[1]);
    const prevClose = toFiniteNumber(qtCells[4]);

    return {
      symbol,
      ...(name === undefined ? {} : { name }),
      date,
      ...(prevClose === undefined || prevClose <= 0 ? {} : { prevClose }),
      points,
      ...(skipped === 0 ? {} : { skipped }),
    };
  },
});
