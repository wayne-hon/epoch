import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  BIYING_QUOTE_VOLUME_MULTIPLIER,
  type BiyingCredentialOptions,
  biyingSymbolFromResponseUrl,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingCode,
} from "./equity.daily-biying";
import { expectRecord, RESEARCH_USER_AGENT, toFiniteNumber, toTrimmedString } from "./shared";

/**
 * Real-time A-share quote snapshot from Biying `GET /hsrl/ssjy/{code}.{market}/{licence}`.
 *
 * - one symbol per request; the licence is part of the **path** (verified), so a
 *   request URL is a secret and this layer never logs it;
 * - the body is a **bare JSON object** (not an array, not an envelope):
 *   `{ t: "YYYY-MM-DD HH:mm:ss", p: 现价, pc: 涨跌幅(%), ud: 涨跌额, v: 成交量,
 *   cje: 成交额(元), hs: 换手率(%), pe, o/h/l, yc: 前收, sz: 总市值(元),
 *   lt: 流通市值(元), zf: 振幅(%), lb, fm, zs, sjl, zdf60, zdfnc }`;
 * - **`v` is 万手, not the 手 the vendor docx table states.** Verified live on
 *   2026-12-06 for 600519.SH: `v = 5.75`, `cje = 8_658_151_399` 元 at ≈1506 元
 *   ⇒ ≈5.75 million 股, and Fuyao's snapshot for the same session reported
 *   5_751_546 股. The endpoint multiplies by 1_000_000; see
 *   `docs/subsystems/biying.md` for the cross-check and re-verification rule;
 * - the payload carries **no security name**; this endpoint never invents one.
 *   It also carries no symbol, so `symbol` is recovered from the request URL
 *   when the transport exposes it (omitted rather than guessed otherwise).
 *
 * Normalised shape: `{ symbol?, price, prevClose, change, changePercent, open,
 * high, low, volume, amount, turnoverRate?, amplitude?, pe?, pb?, marketCap?,
 * floatMarketCap?, date?, time?, timestamp? }`. `changePercent` is a **ratio**
 * (`0.0189` = +1.89%), matching `QuoteSchema.changePercent` elsewhere in the
 * platform; the vendor's percentage is divided by 100. `volume` is 股 and
 * `amount` is 元. Prices are raw/unadjusted for the current session, exactly
 * like `cn.quote.sina` — never splice them onto a forward-adjusted history
 * without checking `usedId`.
 *
 * This endpoint declares no `fallbacks`: a fallback would re-root the
 * `quote.snapshot.cn` resolution order and could make Biying the default
 * primary, which the integration deliberately avoids until it has a longer
 * probe history. `VENDOR_PRIORITY=biying` (or a tier pin) is the explicit
 * opt-in.
 */

export const BIYING_QUOTE_PATH = "/hsrl/ssjy";
export const BIYING_QUOTE_URL = `${BIYING_BASE_URL}${BIYING_QUOTE_PATH}`;
export const BIYING_QUOTE_ENDPOINT_ID = "cn.equity.quote_biying";

const CLOCK_TIME = /^\d{2}:\d{2}:\d{2}$/;
/** Vendor clock cell: `2026-12-04 15:35:03` (space separator, verified). */
const VENDOR_CLOCK = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/;

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
      'symbol must look like "600519", "600519.SH" or "000001.SZ"',
    ),
});

const response = z.object({
  /** Recovered from the request URL when the transport exposes it; never invented. */
  symbol: z.string().min(1).optional(),
  /** Latest trade price (raw, CNY). */
  price: z.number().nonnegative(),
  /** Previous close (raw, CNY). */
  prevClose: z.number().nonnegative(),
  /** `price − prevClose` (CNY); derived when the vendor omits `ud`. */
  change: z.number(),
  /** Ratio vs previous close (`0.0189` = +1.89%), matching `QuoteSchema`. */
  changePercent: z.number(),
  open: z.number().nonnegative(),
  high: z.number().nonnegative(),
  low: z.number().nonnegative(),
  /** Traded volume in 股 (converted from the vendor's 万手). */
  volume: z.number().nonnegative(),
  /** Turnover in 元 (CNY). */
  amount: z.number().nonnegative(),
  /** Turnover rate as a ratio (`0.0046` = 0.46%); vendor `hs / 100`. */
  turnoverRate: z.number().nonnegative().optional(),
  /** Session amplitude as a ratio (`0.0308` = 3.08%); vendor `zf / 100`. */
  amplitude: z.number().nonnegative().optional(),
  /** Dynamic P/E (vendor `pe`), vendor-defined; optional. */
  pe: z.number().optional(),
  /** Price/book (vendor `sjl`); optional. */
  pb: z.number().optional(),
  /** Total market capitalisation in 元 (vendor `sz`). */
  marketCap: z.number().nonnegative().optional(),
  /** Free-float market capitalisation in 元 (vendor `lt`). */
  floatMarketCap: z.number().nonnegative().optional(),
  /** Vendor quote date (`YYYY-MM-DD`, exchange local); omitted when `t` is unusable. */
  date: z.iso.date().optional(),
  /** Vendor quote clock (`HH:MM:SS`, exchange local). */
  time: z.string().regex(CLOCK_TIME).optional(),
  /** `date` + `time` parsed as Asia/Shanghai → ISO-8601 UTC. */
  timestamp: z.iso.datetime({ offset: true }).optional(),
});

export type BiyingQuote = z.infer<typeof response>;

/** `read` output: the vendor object plus the symbol recovered from the URL. */
export interface BiyingQuoteBody {
  symbol?: string;
  /** Raw vendor object (validated by `parse`). */
  payload: unknown;
}

/** Vendor clock cell → `{ date, time, timestamp }`; all omitted when unusable. */
export function parseBiyingClock(value: unknown): {
  date?: string;
  time?: string;
  timestamp?: string;
} {
  const text = toTrimmedString(value);
  if (text === undefined) return {};
  const match = VENDOR_CLOCK.exec(text);
  const date = match?.[1];
  const time = match?.[2];
  if (date === undefined || time === undefined) return {};
  if (!z.iso.date().safeParse(date).success || !CLOCK_TIME.test(time)) return {};
  const parsed = Date.parse(`${date}T${time}+08:00`);
  if (!Number.isFinite(parsed)) return { date, time };
  return { date, time, timestamp: new Date(parsed).toISOString() };
}

/**
 * Parse the snapshot into the normalised quote.
 *
 * A missing/non-numeric required price field is a decode failure, not a 0.00
 * quote: fabricating a price is worse than failing so the caller can fall back.
 * A body-level vendor error object (should it ever arrive with HTTP 200) is
 * mapped through the shared Biying error classifier.
 */
export function parseBiyingQuote(raw: unknown): BiyingQuote {
  let payload: unknown;
  let symbol: string | undefined;

  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const wrapper = raw as Record<string, unknown>;
    if ("payload" in wrapper) {
      symbol = toTrimmedString(wrapper.symbol);
      payload = wrapper.payload;
    } else {
      payload = wrapper;
    }
  } else {
    payload = raw;
  }

  const quote = expectRecord(payload, `${BIYING_QUOTE_ENDPOINT_ID} body`);
  assertNoBiyingEnvelopeError(quote, BIYING_QUOTE_ENDPOINT_ID);

  const required = ["p", "yc", "o", "h", "l", "v", "cje"].map((field) =>
    toFiniteNumber(quote[field]),
  );
  if (required.some((value) => value === undefined)) {
    const missing = ["p", "yc", "o", "h", "l", "v", "cje"].filter(
      (_field, index) => required[index] === undefined,
    );
    throw new Error(
      `${BIYING_QUOTE_ENDPOINT_ID} snapshot has non-numeric fields: ${missing.join(", ")}`,
    );
  }
  const [price, prevClose, open, high, low, lotsWan, amount] = required as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  const rawChange = toFiniteNumber(quote.ud);
  const change = rawChange ?? price - prevClose;
  const rawPercent = toFiniteNumber(quote.pc);
  const changePercent =
    rawPercent !== undefined ? rawPercent / 100 : prevClose > 0 ? change / prevClose : 0;

  const turnoverRate = toFiniteNumber(quote.hs);
  const amplitude = toFiniteNumber(quote.zf);
  const pe = toFiniteNumber(quote.pe);
  const pb = toFiniteNumber(quote.sjl);
  const marketCap = toFiniteNumber(quote.sz);
  const floatMarketCap = toFiniteNumber(quote.lt);
  const clock = parseBiyingClock(quote.t);

  return {
    ...(symbol === undefined ? {} : { symbol }),
    price,
    prevClose,
    change,
    changePercent,
    open,
    high,
    low,
    volume: Math.max(0, Math.round(lotsWan * BIYING_QUOTE_VOLUME_MULTIPLIER)),
    amount: Math.max(0, amount),
    ...(turnoverRate === undefined || turnoverRate < 0 ? {} : { turnoverRate: turnoverRate / 100 }),
    ...(amplitude === undefined || amplitude < 0 ? {} : { amplitude: amplitude / 100 }),
    ...(pe === undefined ? {} : { pe }),
    ...(pb === undefined ? {} : { pb }),
    ...(marketCap === undefined || marketCap < 0 ? {} : { marketCap }),
    ...(floatMarketCap === undefined || floatMarketCap < 0 ? {} : { floatMarketCap }),
    ...(clock.date === undefined ? {} : { date: clock.date }),
    ...(clock.time === undefined ? {} : { time: clock.time }),
    ...(clock.timestamp === undefined ? {} : { timestamp: clock.timestamp }),
  };
}

async function readBiyingQuote(fetchResponse: FetchResponseLike): Promise<BiyingQuoteBody> {
  const payload = await fetchResponse.json();
  const symbol = biyingSymbolFromResponseUrl(fetchResponse);
  return symbol === undefined ? { payload } : { symbol, payload };
}

export type CreateBiyingQuoteEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying quote endpoint.
 *
 * `tier: "probation"` mirrors the daily endpoint: a missing licence is handled
 * by the vendor-level `requiresEnv` exclusion plus the `buildRequest` credential
 * gate instead of an import-time tier flip.
 */
export function createBiyingQuoteEndpoint(
  options: CreateBiyingQuoteEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_QUOTE_ENDPOINT_ID,
    title: "个股实时快照（必盈数据 ssjy）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_QUOTE_URL,
    params,
    sampleParams: { symbol: "600519.SH" },
    response,
    rateLimitClass: "vendor",
    // Realtime snapshot: the platform's quote freshness contract is ≤2s.
    cacheTtlSec: 2,
    authRequired: true,
    tier: "probation",
    capability: "quote.snapshot.cn",
    vendor: "biying",
    notes:
      "必盈数据实时交易（licence 在 URL 路径：/hsrl/ssjy/{code}.{market}/{licence}，不在 header；本层不打印 URL）。" +
      "响应是裸 JSON 对象：p/o/h/l/yc/cje/ud/pc/hs/pe/sz/lt/sjl/zf/t。" +
      "**v 单位实测为万手（×1,000,000→股），厂商 docx 表格写的是手**：2026-12-06 实测 600519.SH v=5.75、cje=8,658,151,399 元、现价 1513 元 → cje/均价≈5.75M 股，与 Fuyao 同场快照 5,751,546 股一致；若厂商修正文档需复核乘数。" +
      "pc 是百分数 → changePercent=pc/100（比率口径）；ud 缺失时用 p-yc 推导；hs/zf 同样 /100 归一化为比率；sz/lt 为总/流通市值（元）；不返回中文名，本端点不伪造 name；symbol 从请求 URL 回填（无 URL 的 transport 则省略，不猜）。" +
      "t='YYYY-MM-DD HH:mm:ss'（交易所本地）→ date/time + timestamp（ISO UTC，+08:00 解析）。" +
      "不复权：除权日前后不能直接拼历史前复权序列。未知/停牌代码若以 200+{code} 返回则按 404→upstream_blocked 等映射；HTTP 非 200 由 executeEndpoint 分类。" +
      "不带 fallbacks：声明 fallback 会改变 quote.snapshot.cn 解析顺序；默认主源仍是 cn.quote.sina，用 VENDOR_PRIORITY=biying 切换。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_QUOTE_ENDPOINT_ID);
      return {
        url: `${BIYING_QUOTE_URL}/${toBiyingCode(String(values.symbol))}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingQuote,
    parse: parseBiyingQuote,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingQuoteEndpoint: EndpointDefinition = createBiyingQuoteEndpoint();
