import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  fromVendorSymbol,
  readCharsetText,
  sinaSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Real-time A-share quote snapshot from Sina's `hq.sinajs.cn` line feed.
 *
 * Request: `https://hq.sinajs.cn/list=sh600519` (one vendor-prefixed code).
 * Response is JavaScript, not JSON: `var hq_str_sh600519="name,open,prevClose,…"`
 * with a `charset=GB18030` body — the Chinese name is mojibake unless the bytes
 * are decoded with that charset (see `readCharsetText`).
 *
 * Field order (34 cells for an SSE listing): 0 name, 1 open, 2 prevClose,
 * 3 price, 4 high, 5 low, 6 bid1, 7 ask1, 8 volume (shares), 9 amount (CNY),
 * 10–29 five bid/ask size/price pairs, 30 date, 31 time, then vendor extras.
 * SZSE/BJSE listings share indices 0–9 and 30–31.
 *
 * The feed is a *live snapshot*, not a close: outside trading hours it repeats
 * the last tick with its own timestamp. An unknown/delisted/suspended code
 * comes back as an empty string — rejected rather than reported as a 0.00 quote.
 */

const SINA_HQ_URL = "https://hq.sinajs.cn/list=";
const SINA_REFERER = "https://finance.sina.com.cn";

/** `var hq_str_<sh|sz|bj><6 digits>="<csv>";` — one assignment per requested code. */
const ASSIGNMENT = /var\s+hq_str_((?:sh|sz|bj)\d{6})\s*=\s*"([^"]*)"/gi;

/** `YYYY-MM-DD` and `HH:MM:SS` as printed by the feed. */
const CLOCK_TIME = /^\d{2}:\d{2}:\d{2}$/;

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
      'symbol must look like "600519", "600519.SH" or "920000.BJ"',
    ),
});

const response = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  open: z.number().nonnegative(),
  prevClose: z.number().nonnegative(),
  price: z.number().nonnegative(),
  high: z.number().nonnegative(),
  low: z.number().nonnegative(),
  /** Traded volume in 股 (shares), already an integer count upstream. */
  volume: z.number().nonnegative(),
  /** Turnover in 元 (CNY). */
  amount: z.number().nonnegative(),
  /** Vendor quote date; absent only when the feed omits/breaks the clock cells. */
  date: z.iso.date().optional(),
  /** Vendor quote time (`HH:MM:SS`, exchange local). */
  time: z.string().regex(CLOCK_TIME).optional(),
});

/** Cell index → normalised field; 6/7 (bid1/ask1) and 30/31 (date/time) are handled apart. */
const NUMBER_CELLS = [
  ["open", 1],
  ["prevClose", 2],
  ["price", 3],
  ["high", 4],
  ["low", 5],
  ["volume", 8],
  ["amount", 9],
] as const;

export const quoteSinaEndpoint = defineEndpoint({
  id: "cn.quote.sina",
  title: "个股实时快照（新浪 hq.sinajs.cn）",
  category: "equity",
  provider: "sina",
  sourceUrl: `${SINA_HQ_URL}sh600519`,
  params,
  sampleParams: { symbol: "600519.SH" },
  response,
  rateLimitClass: "none",
  // Realtime snapshot: the platform's quote freshness contract is ≤2s, and the
  // interface-layer cache still coalesces concurrent readers.
  cacheTtlSec: 2,
  authRequired: false,
  tier: "certified",
  notes:
    "新浪实时行情快照（list=sh600519），需 Referer；响应为 GB18030 文本（按字节解码，否则中文名乱码）。字段：name/open/prevClose/price/high/low，volume 单位股、amount 单位元；date/time 为交易所最近成交时间（收盘后停在 15:00 左右，非数据抓取时间）。**实时非复权**：除权日前后价格不可直接与历史前复权序列拼接。未知/退市/停牌代码返回空串 → decode_error（不伪造 0 价）。单请求一个代码，缓存 2s（实时快照统一 ≤2s；接口层合流并发同参请求）。2026-12-03 实测：600519 1477.02 开/1481.78 昨收/1485.00 现价，290 bytes，~129ms。",
  buildRequest: (values) => ({
    url: `${SINA_HQ_URL}${sinaSymbol(String(values.symbol))}`,
    headers: upstreamHeaders(SINA_REFERER),
  }),
  read: (fetchResponse) => readCharsetText(fetchResponse),
  parse: (raw) => {
    const text = typeof raw === "string" ? raw : String(raw ?? "");
    const assignments = [...text.matchAll(ASSIGNMENT)];
    if (assignments.length === 0) {
      throw new Error(
        "sina hq response carried no hq_str assignment (markup/error page instead of a quote line)",
      );
    }

    const quoted = assignments.find((match) => (match[2] ?? "").trim().length > 0);
    if (!quoted) {
      const codes = assignments.map((match) => match[1] ?? "").join(", ");
      throw new Error(
        `sina hq returned an empty quote for ${codes || "the requested symbol"} (unknown, delisted or suspended)`,
      );
    }

    const vendorCode = quoted[1] as string;
    const symbol = fromVendorSymbol(vendorCode);
    if (!symbol) throw new Error(`sina hq returned an unusable code key "${vendorCode}"`);

    const cells = (quoted[2] as string).split(",");
    if (cells.length < 10) {
      throw new Error(
        `sina hq quote for ${vendorCode} has ${cells.length} cells, expected at least 10`,
      );
    }

    const name = toTrimmedString(cells[0]);
    if (!name) throw new Error(`sina hq quote for ${vendorCode} is missing its name cell`);

    const numbers: Record<string, number> = {};
    for (const [field, index] of NUMBER_CELLS) {
      const parsed = toFiniteNumber(cells[index]);
      if (parsed === undefined) {
        throw new Error(`sina hq quote for ${vendorCode} has a non-numeric "${field}" cell`);
      }
      numbers[field] = parsed;
    }

    const dateText = toTrimmedString(cells[30]);
    const timeText = toTrimmedString(cells[31]);
    const date = dateText && z.iso.date().safeParse(dateText).success ? dateText : undefined;
    const time = timeText && CLOCK_TIME.test(timeText) ? timeText : undefined;

    return {
      symbol,
      name,
      open: numbers.open as number,
      prevClose: numbers.prevClose as number,
      price: numbers.price as number,
      high: numbers.high as number,
      low: numbers.low as number,
      volume: Math.max(0, numbers.volume as number),
      amount: Math.max(0, numbers.amount as number),
      ...(date === undefined ? {} : { date }),
      ...(time === undefined ? {} : { time }),
    };
  },
});
