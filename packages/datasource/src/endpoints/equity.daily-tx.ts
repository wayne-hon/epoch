import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  expectArray,
  expectRecord,
  fromVendorSymbol,
  tencentSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Daily OHLCV bars from Tencent's `fqkline` interface (the working fallback for
 * `cn.equity.daily` while Eastmoney's push2his keeps resetting the egress IP).
 *
 * Request shape: `param=<sh|sz><code>,day,<from>,<to>,<count>,qfq`. `count` is
 * mandatory — omitting it makes the vendor answer with only a `version` block
 * and no bars (measured 2026-12-03) — so `limit` always goes on the wire.
 *
 * Payload shape: `data.<code>.qfqday` (forward-adjusted) or `.day` (raw), an
 * array of rows ordered `[date, open, close, high, low, volume(手)]` — note the
 * vendor order is open-close-high-low, not OHLC. Rows with a corporate action
 * carry a seventh element (a dividend object) which is ignored here.
 *
 * Normalised shape: `{ symbol, bars: [{ date, open, high, low, close, volume }] }`
 * with volume converted 手→股 (×100), rows sorted by ascending date, duplicate
 * dates collapsed and invalid rows (non-numeric, OHLC ≤ 0, high < low) dropped.
 */

const TENCENT_KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get";
const TENCENT_REFERER = "https://gu.qq.com/";
/** Tencent caps `count` at 640 daily bars per request. */
const MAX_LIMIT = 640;

const params = z
  .object({
    symbol: z
      .string()
      .regex(
        /^\d{6}(?:\.(?:SH|SZ))?$/,
        'symbol must look like "600519", "600519.SH" or "000001.SZ"',
      ),
    /** Inclusive window start (`YYYY-MM-DD`); omitted means "as far back as the vendor goes". */
    from: z.iso.date().optional(),
    /** Inclusive window end (`YYYY-MM-DD`); omitted means "latest". */
    to: z.iso.date().optional(),
    /** Max bars requested (`count`); the vendor may return one extra on an empty window. */
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(120),
  })
  .refine(
    (values) => values.from === undefined || values.to === undefined || values.from <= values.to,
    {
      message: "from must be earlier than or equal to to",
      path: ["from"],
    },
  );

const bar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  volume: z.number().nonnegative(),
});

const response = z.object({
  symbol: z.string().min(1),
  bars: z.array(bar),
});

export const equityDailyTencentEndpoint = defineEndpoint({
  id: "cn.equity.daily_tx",
  title: "个股日线（腾讯 fqkline 前复权）",
  category: "equity",
  provider: "tencent",
  sourceUrl: TENCENT_KLINE_URL,
  params,
  sampleParams: { symbol: "600519.SH", from: "2024-01-01", to: "2024-01-31", limit: 5 },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 60,
  authRequired: false,
  tier: "certified",
  fallbacks: ["cn.equity.kline_sina"],
  notes:
    '腾讯 fqkline qfq 日线：默认前复权（除权后历史价会追溯重算，非 PIT；与东财 fqt=1 同类差异）。上游行顺序为 [date, open, close, high, low, volume(手)]（开-收-高-低，不是 OHLC），这里归一化为 OHLC 并 volume×100→股；价格保留上游 3 位小数（东财 qfq 为 2 位，两者可能有 0.001 级差异）；count 上限 640；传 from/to 的 bounded 窗口不会超发（历史足够时恰好 limit 根），未传时用 1990-01-01..2099-12-31 的宽窗口（裸空窗口会多返 1 根），因此 bars 长度 <= limit。2026-12-03 实测可用：2024 全年 242 根 / 19KB / ~150ms。不支持北交所（bj 前缀无 qfq 数据）。第二轮增加 `fallbacks: ["cn.equity.kline_sina"]`（备胎的备胎：腾讯失败时降级到新浪不复权日线，volume 同为股、但复权口径不同，调用方按 usedId 判断）。',
  buildRequest: (values) => {
    const code = tencentSymbol(String(values.symbol));
    // A bare `,,` window makes the vendor return `count + 1` bars (measured:
    // limit=3 → 4). Always sending a bounded window keeps `limit` exact and also
    // means `from`/`to` are honoured as the window (count = max tail of it).
    const from = values.from === undefined ? "1990-01-01" : String(values.from);
    const to = values.to === undefined ? "2099-12-31" : String(values.to);
    const param = [code, "day", from, to, String(values.limit), "qfq"].join(",");
    const query = new URLSearchParams({ param });
    return {
      url: `${TENCENT_KLINE_URL}?${query.toString()}`,
      headers: upstreamHeaders(TENCENT_REFERER),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "tencent kline");
    const data = expectRecord(root.data, "tencent kline .data");
    const codes = Object.keys(data).filter((key) => /^(sh|sz)\d{6}$/i.test(key));
    const code = codes[0];
    if (!code) {
      throw new Error("tencent kline .data has no sh/sz stock code key");
    }
    const block = expectRecord(data[code], `tencent kline .data.${code}`);
    // `qfqday` for an adjusted request, `day` for an unadjusted one; a stock with
    // no corporate actions may only carry `day`.
    const rawRows = block.qfqday ?? block.day;
    if (rawRows === undefined) {
      throw new Error(`tencent kline .data.${code} has neither qfqday nor day`);
    }
    const rows = expectArray(rawRows, `tencent kline .data.${code}.qfqday`);

    // Keyed by date: a re-sorted payload and duplicate rows both collapse to one
    // bar per trading day, and a broken row is dropped instead of poisoning the
    // whole series.
    const byDate = new Map<string, z.infer<typeof bar>>();
    let skipped = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) {
        skipped += 1;
        continue;
      }
      const date = toTrimmedString(row[0]);
      const numbers = row.slice(1, 6).map(toFiniteNumber);
      if (
        !date ||
        !z.iso.date().safeParse(date).success ||
        numbers.some((value) => value === undefined)
      ) {
        skipped += 1;
        continue;
      }
      const [open, close, high, low, volume] = numbers as [number, number, number, number, number];
      if (open <= 0 || close <= 0 || high <= 0 || low <= 0 || high < low || volume < 0) {
        skipped += 1;
        continue;
      }
      byDate.set(date, {
        date,
        open,
        high,
        low,
        close,
        // 手 → 股; rounding kills float noise such as 32156.000 * 100.
        volume: Math.round(volume * 100),
      });
    }

    if (byDate.size === 0 && rows.length > 0) {
      throw new Error(
        `tencent kline .data.${code} returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    const symbol = fromVendorSymbol(code);
    if (!symbol) {
      throw new Error(`tencent kline returned an unusable code key "${code}"`);
    }
    const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
    return { symbol, bars };
  },
});
