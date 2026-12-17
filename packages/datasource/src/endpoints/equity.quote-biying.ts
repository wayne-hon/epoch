import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  BIYING_QUOTE_VOLUME_MULTIPLIER,
  type BiyingCredentialOptions,
  biyingStockSymbol,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingCode,
} from "./equity.daily-biying";
import { expectRecord, RESEARCH_USER_AGENT, toFiniteNumber, toTrimmedString } from "./shared";

/**
 * Real-time A-share quote snapshot from Biying `GET /hsrl/ssjy/{code}/{licence}`.
 *
 * - one symbol per request; the licence is part of the **path** (verified), so a
 *   request URL is a secret and this layer never logs it;
 * - the body is a **bare JSON object** (not an array, not an envelope):
 *   `{ t: "YYYY-MM-DD HH:mm:ss", p: 现价, pc: 涨跌幅(%), ud: 涨跌额, v: 成交量,
 *   cje: 成交额(元), hs: 换手率(%), pe, o/h/l, yc: 前收, sz: 总市值(元),
 *   lt: 流通市值(元), zf: 振幅(%), lb, fm, zs, sjl, zdf60, zdfnc }`;
 * - volume is checked against turnover; see snapshotShares.
 * - the payload carries **no security name**; this endpoint never invents one.
 *   The validated request supplies the symbol, not the response URL.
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
 * Quote order is resolved by the capability layer, not by endpoint-local fallbacks.
 */

export const BIYING_QUOTE_PATH = "/hsrl/ssjy";
export const BIYING_QUOTE_URL = `${BIYING_BASE_URL}${BIYING_QUOTE_PATH}`;
export const BIYING_QUOTE_ENDPOINT_ID = "cn.equity.quote_biying";

/** Historical snapshots used 万手, official examples use 手. Only accept a unique
 * unit consistent with the turnover scale; never estimate shares from price. */
export function snapshotShares(units: number | undefined, amount: number, price: number) {
  if (units === undefined || units < 0 || amount < 0 || !(price > 0)) return undefined;
  if (units === 0 && amount === 0) return 0;
  const candidates = [100, BIYING_QUOTE_VOLUME_MULTIPLIER]
    .map((m) => Math.round(units * m))
    .filter(
      (n) =>
        Number.isSafeInteger(n) &&
        n > 0 &&
        amount / (n * price) >= 0.5 &&
        amount / (n * price) <= 2,
    );
  return candidates.length === 1 ? candidates[0] : undefined;
}
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
/** Vendor clock cell: `2026-12-04 15:35:03` (space separator, verified). */
const VENDOR_CLOCK = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/;

const params = z.object({
  symbol: biyingStockSymbol,
});

const response = z.object({
  /** Validated request symbol. */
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

/** `read` output: the vendor object plus the validated request symbol. */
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
  const [price, prevClose, open, high, low, units, amount] = required as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  const volume = snapshotShares(units, amount, price);
  if (volume === undefined) throw new Error("Unverifiable quote volume");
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
    volume,
    amount,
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
      "必盈数据实时交易（licence 在 URL 路径：/hsrl/ssjy/{code}/{licence}，不在 header；本层不打印 URL）。" +
      "响应是裸 JSON 对象：p/o/h/l/yc/cje/ud/pc/hs/pe/sz/lt/sjl/zf/t。" +
      "成交额与价格交叉校验 v 的手/万手口径，冲突时不可用。" +
      "pc、hs、zf 除以 100 归一为比率；sz/lt 为总/流通市值（元）；symbol 取自校验后的请求参数，非上游回显。" +
      "t='YYYY-MM-DD HH:mm:ss'（交易所本地）→ date/time + timestamp（ISO UTC，+08:00 解析）。" +
      "不复权：除权日前后不能直接拼历史前复权序列。实际来源取决于能力链配置。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_QUOTE_ENDPOINT_ID);
      return {
        url: `${BIYING_QUOTE_URL}/${toBiyingCode(String(values.symbol)).slice(0, 6)}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: async (r, p) => ({ payload: await r.json(), symbol: toBiyingCode(String(p.symbol)) }),
    parse: parseBiyingQuote,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingQuoteEndpoint: EndpointDefinition = createBiyingQuoteEndpoint();
