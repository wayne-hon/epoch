import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  hkStockCode,
  hkTicker,
  readCharsetText,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
  usSinaQuoteCode,
  usTicker,
} from "./shared";

/**
 * Real-time US / HK quote snapshots from Sina's `hq.sinajs.cn` line feed.
 *
 * Both are `var hq_str_<code>="<csv>"` JavaScript, not JSON, and the body is
 * GBK/GB18030 (`readCharsetText` decodes the bytes so the Chinese name is not
 * mojibake). A delisted/unknown/suspended code answers with an **empty string**,
 * which is rejected instead of being reported as a 0.00 quote.
 *
 * US (`list=gb_aapl`) cells, measured 2026-12-05:
 * `name, price, changePct, datetime, change, open, high, low, 52wHigh, 52wLow,
 * volume, avgVolume, marketCap, eps, pe, ...` — `prevClose` is derived as
 * `price - change` (345.87 - (-0.98) = 346.85, which matches the vendor's own
 * later `prevClose` cell), volume is shares and marketCap is USD. The feed's
 * `datetime` string is passed through verbatim as `asOf`; the endpoint does not
 * claim a timezone for it (Sina prints its own clock), only the *exchange*
 * timezone for the date fields.
 *
 * HK (`list=hk00700`) cells:
 * `englishName, name, open, prevClose, high, low, price, change, changePct,
 * bid1, ask1, amount, volume, ..., 52wHigh, 52wLow, date(YYYY/MM/DD), time(HH:MM)`.
 * No derivation is needed: the snapshot already carries prevClose and turnover.
 */

const SINA_HQ_URL = "https://hq.sinajs.cn/list=";
const SINA_REFERER = "https://finance.sina.com.cn";

/** `var hq_str_gb_aapl="<csv>";` — the US assignment. */
const US_ASSIGNMENT = /var\s+hq_str_gb_([a-z0-9._]+)\s*=\s*"([^"]*)"/gi;
/** `var hq_str_hk00700="<csv>";` — the HK assignment. */
const HK_ASSIGNMENT = /var\s+hq_str_hk(\d{5})\s*=\s*"([^"]*)"/gi;

/** `08:41:12` and `16:06` (the HK clock omits seconds) both become `HH:MM:SS`. */
function clockOf(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return undefined;
  return `${match[1]}:${match[2]}:${match[3] ?? "00"}`;
}

/** `2026/12/04` -> `2026-12-04`; `undefined` when the cells are absent/broken. */
function isoDateOf(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const match = /^(\d{4})[/-](\d{2})[/-](\d{2})$/.exec(text);
  if (!match) return undefined;
  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  return z.iso.date().safeParse(iso).success ? iso : undefined;
}

/** Round to 4 decimals so the derived prevClose does not carry float noise. */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

const usQuoteResponse = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  currency: z.literal("USD"),
  /** Exchange timezone (daily-bar dates); the vendor clock is passed as `asOf`. */
  timezone: z.literal("America/New_York"),
  price: z.number().positive(),
  change: z.number(),
  /** Percent, already scaled by the vendor (`-0.28` = -0.28%). */
  changePct: z.number(),
  /** Derived: `price - change`. */
  prevClose: z.number().positive(),
  open: z.number().nonnegative(),
  high: z.number().nonnegative(),
  low: z.number().nonnegative(),
  high52w: z.number().nonnegative().optional(),
  low52w: z.number().nonnegative().optional(),
  /** Shares. */
  volume: z.number().nonnegative(),
  /** Average volume the vendor attaches to the ticker. */
  avgVolume: z.number().nonnegative().optional(),
  /** Total market capitalisation in USD. */
  marketCap: z.number().nonnegative().optional(),
  eps: z.number().optional(),
  pe: z.number().optional(),
  /** Vendor clock string, verbatim (`2026-12-05 09:16:07`). */
  asOf: z.string().min(1),
  date: z.iso.date().optional(),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}:\d{2}$/)
    .optional(),
});

const hkQuoteResponse = z.object({
  symbol: z.string().min(1),
  /** Chinese name (falls back to the English one when the vendor omits it). */
  name: z.string().min(1),
  englishName: z.string().min(1).optional(),
  currency: z.literal("HKD"),
  timezone: z.literal("Asia/Hong_Kong"),
  price: z.number().positive(),
  change: z.number(),
  changePct: z.number(),
  /** Vendor-provided previous close. */
  prevClose: z.number().positive(),
  open: z.number().nonnegative(),
  high: z.number().nonnegative(),
  low: z.number().nonnegative(),
  bid1: z.number().nonnegative().optional(),
  ask1: z.number().nonnegative().optional(),
  high52w: z.number().nonnegative().optional(),
  low52w: z.number().nonnegative().optional(),
  /** Turnover in HKD. */
  amount: z.number().nonnegative(),
  /** Shares. */
  volume: z.number().nonnegative(),
  date: z.iso.date().optional(),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}:\d{2}$/)
    .optional(),
});

export const quoteUsSinaEndpoint = defineEndpoint({
  id: "us.quote.sina",
  title: "美股实时快照（新浪 hq.sinajs.cn gb_ 前缀）",
  category: "equity",
  provider: "sina",
  sourceUrl: `${SINA_HQ_URL}gb_aapl`,
  params: z.object({
    symbol: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*$/,
        'symbol must be a US ticker like "AAPL"',
      ),
  }),
  sampleParams: { symbol: "AAPL" },
  response: usQuoteResponse,
  rateLimitClass: "none",
  cacheTtlSec: 5,
  authRequired: false,
  tier: "certified",
  notes:
    "新浪美股实时快照（hq.sinajs.cn/list=gb_aapl，需 Referer finance.sina.com.cn；响应 GBK/GB18030，按 charset 解码否则中文名乱码）。字段（2026-12-05 实测 AAPL 349 B）：name/price/changePct/datetime/change/open/high/low/52wHigh/52wLow/volume(股)/avgVolume/marketCap(USD)/eps/pe；**prevClose 由 price-change 推导**（345.87-(-0.98)=346.85，与上游第 27 个字段一致），不额外声称上游未给的字段（amount 缺失即不输出）。`asOf` 原样透传上游时间字符串（新浪自己的钟，不假设时区），`date`/`time` 仅当能被严格解析时才输出；currency=USD、timezone=America/New_York 是**交易所口径**。未知/退市/停牌代码返回空串 -> decode_error（不伪造 0 价）。缓存 5s。",
  buildRequest: (values) => ({
    url: `${SINA_HQ_URL}${usSinaQuoteCode(String(values.symbol))}`,
    headers: upstreamHeaders(SINA_REFERER),
  }),
  read: (fetchResponse) => readCharsetText(fetchResponse),
  parse: (raw) => {
    const text = typeof raw === "string" ? raw : String(raw ?? "");
    const assignments = [...text.matchAll(US_ASSIGNMENT)];
    if (assignments.length === 0) {
      throw new Error(
        "sina us hq response carried no gb_ hq_str assignment (markup/error page instead of a quote line)",
      );
    }
    const quoted = assignments.find((match) => (match[2] ?? "").trim().length > 0);
    if (!quoted) {
      const codes = assignments.map((match) => match[1] ?? "").join(", ");
      throw new Error(
        `sina us hq returned an empty quote for ${codes || "the requested ticker"} (unknown, delisted or suspended)`,
      );
    }

    const vendorTicker = (quoted[1] as string).toUpperCase();
    const symbol = usTicker(vendorTicker);
    const cells = (quoted[2] as string).split(",");
    if (cells.length < 15) {
      throw new Error(
        `sina us hq quote for ${vendorTicker} has ${cells.length} cells, expected at least 15`,
      );
    }

    const name = toTrimmedString(cells[0]);
    if (!name) throw new Error(`sina us hq quote for ${vendorTicker} is missing its name cell`);

    const readNumber = (index: number): number | undefined => toFiniteNumber(cells[index]);
    const price = readNumber(1);
    const change = readNumber(4);
    if (price === undefined || change === undefined) {
      throw new Error(`sina us hq quote for ${vendorTicker} has a non-numeric price/change cell`);
    }
    if (price <= 0) {
      throw new Error(`sina us hq quote for ${vendorTicker} has no traded price (got ${price})`);
    }

    const dateText = toTrimmedString(cells[3]);
    if (!dateText) {
      throw new Error(`sina us hq quote for ${vendorTicker} is missing its timestamp cell`);
    }
    const [dateCell, timeCell] = dateText.split(/\s+/);
    const date = isoDateOf(dateCell);
    const time = clockOf(timeCell);

    return {
      symbol,
      name,
      currency: "USD" as const,
      timezone: "America/New_York" as const,
      price,
      change,
      changePct: readNumber(2) ?? 0,
      prevClose: round4(price - change),
      open: readNumber(5) ?? 0,
      high: readNumber(6) ?? 0,
      low: readNumber(7) ?? 0,
      ...optionalNumber("high52w", readNumber(8)),
      ...optionalNumber("low52w", readNumber(9)),
      volume: Math.max(0, readNumber(10) ?? 0),
      ...optionalNumber("avgVolume", readNumber(11)),
      ...optionalNumber("marketCap", readNumber(12)),
      ...optionalNumber("eps", readNumber(13)),
      ...optionalNumber("pe", readNumber(14)),
      asOf: dateText,
      ...(date === undefined ? {} : { date }),
      ...(time === undefined ? {} : { time }),
    };
  },
});

export const quoteHkSinaEndpoint = defineEndpoint({
  id: "hk.quote.sina",
  title: "港股实时快照（新浪 hq.sinajs.cn hk 前缀）",
  category: "equity",
  provider: "sina",
  sourceUrl: `${SINA_HQ_URL}hk00700`,
  params: z.object({
    symbol: z
      .string()
      .trim()
      .regex(/^\d{1,5}(?:\.HK)?$/i, 'symbol must look like "00700", "0700.HK" or "700"'),
  }),
  sampleParams: { symbol: "00700" },
  response: hkQuoteResponse,
  rateLimitClass: "none",
  cacheTtlSec: 5,
  authRequired: false,
  tier: "certified",
  notes:
    "新浪港股实时快照（hq.sinajs.cn/list=hk00700，需 Referer finance.sina.com.cn；响应 GBK/GB18030，按 charset 解码否则中文名乱码）。字段（2026-12-05 实测 00700 174 B）：0 英文名/1 中文名/2 今开/3 昨收/4 最高/5 最低/6 现价/7 涨跌额/8 涨跌幅%/9 买一/10 卖一/11 成交额(HKD)/12 成交量(股)/15 52周高/16 52周低/17 日期(YYYY/MM/DD)/18 时间(HH:MM)；amount/volume 直接取上游，不需要推导。symbol 归一化为 5 位 HKEX 代码 `00700.HK`（输入 `0700.HK`/`700` 也接受）。未知/退市代码返回空串 -> decode_error（不伪造 0 价）。缓存 5s。",
  buildRequest: (values) => ({
    url: `${SINA_HQ_URL}hk${hkStockCode(String(values.symbol))}`,
    headers: upstreamHeaders(SINA_REFERER),
  }),
  read: (fetchResponse) => readCharsetText(fetchResponse),
  parse: (raw) => {
    const text = typeof raw === "string" ? raw : String(raw ?? "");
    const assignments = [...text.matchAll(HK_ASSIGNMENT)];
    if (assignments.length === 0) {
      throw new Error(
        "sina hk hq response carried no hk hq_str assignment (markup/error page instead of a quote line)",
      );
    }
    const quoted = assignments.find((match) => (match[2] ?? "").trim().length > 0);
    if (!quoted) {
      const codes = assignments.map((match) => match[1] ?? "").join(", ");
      throw new Error(
        `sina hk hq returned an empty quote for ${codes || "the requested code"} (unknown, delisted or suspended)`,
      );
    }

    const vendorCode = quoted[1] as string;
    const symbol = hkTicker(vendorCode);
    const cells = (quoted[2] as string).split(",");
    if (cells.length < 19) {
      throw new Error(
        `sina hk hq quote for ${vendorCode} has ${cells.length} cells, expected at least 19`,
      );
    }

    const readNumber = (index: number): number | undefined => toFiniteNumber(cells[index]);
    const price = readNumber(6);
    if (price === undefined || price <= 0) {
      throw new Error(`sina hk hq quote for ${vendorCode} has no traded price`);
    }
    const chineseName = toTrimmedString(cells[1]);
    const englishName = toTrimmedString(cells[0]);
    const name = chineseName ?? englishName;
    if (!name) throw new Error(`sina hk hq quote for ${vendorCode} is missing its name cells`);

    const date = isoDateOf(toTrimmedString(cells[17]));
    const time = clockOf(toTrimmedString(cells[18]));

    return {
      symbol,
      name,
      ...(englishName === undefined ? {} : { englishName }),
      currency: "HKD" as const,
      timezone: "Asia/Hong_Kong" as const,
      price,
      change: readNumber(7) ?? 0,
      changePct: readNumber(8) ?? 0,
      prevClose: Math.max(0, readNumber(3) ?? 0),
      open: Math.max(0, readNumber(2) ?? 0),
      high: Math.max(0, readNumber(4) ?? 0),
      low: Math.max(0, readNumber(5) ?? 0),
      ...optionalNumber("bid1", readNumber(9)),
      ...optionalNumber("ask1", readNumber(10)),
      amount: Math.max(0, readNumber(11) ?? 0),
      volume: Math.max(0, readNumber(12) ?? 0),
      ...optionalNumber("high52w", readNumber(15)),
      ...optionalNumber("low52w", readNumber(16)),
      ...(date === undefined ? {} : { date }),
      ...(time === undefined ? {} : { time }),
    };
  },
});

/** Spread a parsed number into an optional field only when the cell parsed. */
function optionalNumber(field: string, value: number | undefined): Record<string, number> {
  return value === undefined ? {} : { [field]: value };
}
