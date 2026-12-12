import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_ALL_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import { toBiyingPoolSymbol } from "./equity.pools-biying";
import { parseBiyingClock } from "./equity.quote-biying";
import { asRecord, expectArray, RESEARCH_USER_AGENT, toFiniteNumber } from "./shared";

/**
 * Whole-market A-share snapshot from Biying (必盈数据) —
 * `GET https://all.biyingapi.com/hsrl/real/all/{licence}`.
 *
 * Why this endpoint exists: it is the only single-request source of **market
 * capitalisation** for the whole A-share market. The local `instruments` table
 * carries `shares_outstanding` for 20 of 289 symbols, which cannot size a
 * market map; this payload carries `sz` (total market cap) and `lt` (float
 * market cap) for every listed stock, together with the same realtime quote
 * fields as the single-symbol snapshot.
 *
 * Live probe (2026-12-06): HTTP 200, 1,603,089 bytes, **5,930 rows**, one
 * object per listed stock:
 * `{ dm, p 最新价, pc 涨跌幅(%), ud 涨跌额, v 成交量(万手), cje 成交额(元),
 *    zf 振幅(%), hs 换手率(%), pe, lb 量比, fm, h/l/o 高低开, yc 前收,
 *    sz 总市值(元), lt 流通市值(元), zs, sjl 市净率, zdf60 60日涨跌幅(%),
 *    zdfnc 年初至今涨跌幅(%), t 打印时间 }`.
 *
 * The screener consumes the whole row, so the optional vendor cells are kept
 * too (`turnoverRate` hs, `amplitude` zf, `pe`, `pb` sjl, `volumeRatio` lb,
 * `pct60` zdf60, `pctYtd` zdfnc): they are the only single-request source of
 * screening metrics for the whole market. Like the capitalisation cells, a
 * missing/unusable cell is **omitted, never zero-filled** — the screener treats
 * a missing field as "does not participate in this condition", and a 0 would
 * silently become a real value. Percent cells are converted to the platform's
 * ratio convention (`hs / 100`), matching `cn.equity.quote_biying`.
 *
 * Contract notes:
 * - the licence is a path segment; nothing in this layer logs or echoes a URL;
 * - the body is a **bare JSON array** and has **no `jys` exchange column** — the
 *   symbol's exchange is recovered from the six-digit code by the same rule the
 *   pool endpoints use (`toBiyingPoolSymbol`), so `600519` → `600519.SH`,
 *   `000001` → `000001.SZ`, `920826` → `920826.BJ`;
 * - `v` is in 万手 (10,000 lots = 1,000,000 shares), which is the vendor's own
 *   quirk: the column is labelled 手 in the vendor documentation. Measured
 *   cross-check: 600519 `cje 8,658,151,400 元` ÷ `p 1,513` ≈ 5.72M shares, and
 *   `v 5.75` × 1,000,000 = 5.75M — the 手 reading would give 575 shares and is
 *   impossible. `volume` is therefore `v × 1,000,000` rounded, in 股;
 * - `sz`/`lt` are kept as CNY numbers; a missing cell is omitted, never zeroed,
 *   because a zero market cap would silently collapse a tile to nothing;
 * - rows without a usable symbol, price or clock are dropped **and counted**
 *   (`skipped`), so the payload degrades gracefully instead of failing whole.
 *
 * Cache 30s: this is a 1.6 MB payload and the capitalisation only changes with
 * the price, so a longer window than the single-symbol snapshot is appropriate.
 * No `fallbacks`: no other registered source serves the whole market in one
 * call, and a fallback would silently turn it into N requests.
 */

export const BIYING_ALL_QUOTE_PATH = "/hsrl/real/all";
export const BIYING_ALL_QUOTE_URL = `${BIYING_ALL_BASE_URL}${BIYING_ALL_QUOTE_PATH}`;
export const BIYING_ALL_QUOTE_ENDPOINT_ID = "cn.quote.all_biying";

/** Vendor `v` for this payload is 万手 → 1,000,000 股 per unit. */
export const BIYING_ALL_QUOTE_VOLUME_MULTIPLIER = 1_000_000;

const params = z.object({});

const quote = z.object({
  /** Platform symbol with the exchange suffix recovered from the bare code. */
  symbol: z.string().min(1),
  /** Latest trade price (raw/unadjusted, CNY). */
  price: z.number().nonnegative(),
  /** Previous close (raw, CNY). */
  prevClose: z.number().nonnegative(),
  /** Ratio vs previous close (`0.0202` = +2.02%), matching the platform. */
  changePercent: z.number(),
  /** Traded volume in 股 (vendor `v` 万手 × 1,000,000). */
  volume: z.number().nonnegative(),
  /** Turnover in 元 (CNY). */
  amount: z.number().nonnegative(),
  /** Total market capitalisation in 元 (CNY); omitted when the cell is unusable. */
  marketCap: z.number().nonnegative().optional(),
  /** Free-float market capitalisation in 元 (CNY); omitted when unusable. */
  floatMarketCap: z.number().nonnegative().optional(),
  /** Turnover rate as a ratio (`0.0321` = 3.21%); vendor `hs % / 100`. */
  turnoverRate: z.number().nonnegative().optional(),
  /** Session amplitude as a ratio (`0.05` = 5%); vendor `zf % / 100`. */
  amplitude: z.number().nonnegative().optional(),
  /** Dynamic P/E (vendor `pe`); vendor-defined, can be negative. */
  pe: z.number().optional(),
  /** Price/book (vendor `sjl`); can be negative when equity is negative. */
  pb: z.number().optional(),
  /** Volume ratio (vendor `lb`); omitted when unusable. */
  volumeRatio: z.number().nonnegative().optional(),
  /** 60-session change as a ratio (`-0.125` = −12.5%); vendor `zdf60 % / 100`. */
  pct60: z.number().optional(),
  /** Year-to-date change as a ratio; vendor `zdfnc % / 100`. */
  pctYtd: z.number().optional(),
  /** Vendor clock as ISO-8601 with the `+08:00` exchange offset. */
  time: z.iso.datetime({ offset: true }),
});

const response = z.object({
  quotes: z.array(quote),
  /** Rows dropped: unusable price/clock/symbol cells. */
  skipped: z.number().int().nonnegative().optional(),
  /** Number of vendor rows received (including dropped ones). */
  received: z.number().int().nonnegative(),
});

export type BiyingAllQuote = z.infer<typeof quote>;
export type BiyingAllQuoteBody = z.infer<typeof response>;

/** Optional non-negative cell: omitted (not zero-filled) when unusable. */
function optionalNonNegative(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined || parsed < 0 ? undefined : parsed;
}

/** Optional percent cell → platform ratio (÷100); omitted when unusable. */
function optionalRatio(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined ? undefined : parsed / 100;
}

/** Optional non-negative percent cell → ratio (÷100); omitted when unusable. */
function optionalNonNegativeRatio(value: unknown): number | undefined {
  const parsed = optionalRatio(value);
  return parsed === undefined || parsed < 0 ? undefined : parsed;
}

/**
 * One vendor row → the normalised quote; `undefined` when the row is unusable.
 *
 * The whole point of the shape is the market caps, so a row keeps whatever cap
 * cells the vendor printed and never invents a missing one.
 */
export function parseBiyingAllQuoteRow(raw: unknown): BiyingAllQuote | undefined {
  const row = asRecord(raw);
  if (row === undefined || row.error !== undefined) return undefined;

  const symbol = toBiyingPoolSymbol(row.dm);
  if (symbol === undefined) return undefined;

  const price = toFiniteNumber(row.p);
  if (price === undefined || price <= 0) return undefined;
  const prevClose = toFiniteNumber(row.yc);
  if (prevClose === undefined || prevClose < 0) return undefined;

  const rawPercent = toFiniteNumber(row.pc);
  const changePercent =
    rawPercent !== undefined ? rawPercent / 100 : prevClose > 0 ? price / prevClose - 1 : 0;

  const lots = toFiniteNumber(row.v);
  const volume =
    lots !== undefined && lots >= 0 ? Math.round(lots * BIYING_ALL_QUOTE_VOLUME_MULTIPLIER) : 0;
  const amount = optionalNonNegative(row.cje);
  if (amount === undefined) return undefined;

  const clock = parseBiyingClock(row.t);
  if (clock.date === undefined || clock.time === undefined) return undefined;

  const marketCap = optionalNonNegative(row.sz);
  const floatMarketCap = optionalNonNegative(row.lt);
  const turnoverRate = optionalNonNegativeRatio(row.hs);
  const amplitude = optionalNonNegativeRatio(row.zf);
  const pe = toFiniteNumber(row.pe);
  const pb = toFiniteNumber(row.sjl);
  const volumeRatio = optionalNonNegative(row.lb);
  const pct60 = optionalRatio(row.zdf60);
  const pctYtd = optionalRatio(row.zdfnc);

  return {
    symbol,
    price,
    prevClose,
    changePercent,
    volume,
    amount,
    ...(marketCap === undefined ? {} : { marketCap }),
    ...(floatMarketCap === undefined ? {} : { floatMarketCap }),
    ...(turnoverRate === undefined ? {} : { turnoverRate }),
    ...(amplitude === undefined ? {} : { amplitude }),
    ...(pe === undefined ? {} : { pe }),
    ...(pb === undefined ? {} : { pb }),
    ...(volumeRatio === undefined ? {} : { volumeRatio }),
    ...(pct60 === undefined ? {} : { pct60 }),
    ...(pctYtd === undefined ? {} : { pctYtd }),
    time: `${clock.date}T${clock.time}+08:00`,
  };
}

/**
 * Parse the vendor's bare array into quotes, counting dropped rows.
 *
 * Duplicate symbols (a code reused across boards) keep the last occurrence;
 * `received` is the raw vendor row count so a caller can tell "small market"
 * from "lost rows".
 */
export function parseBiyingAllQuotes(raw: unknown): BiyingAllQuoteBody {
  let rows: readonly unknown[];
  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const record = asRecord(raw);
    if (record !== undefined) {
      assertNoBiyingEnvelopeError(record, BIYING_ALL_QUOTE_ENDPOINT_ID);
      if (Array.isArray(record.data)) rows = record.data;
      else
        throw new Error(
          `${BIYING_ALL_QUOTE_ENDPOINT_ID} body is neither a JSON array nor an error object`,
        );
    } else {
      throw new Error(
        `${BIYING_ALL_QUOTE_ENDPOINT_ID} body is neither a JSON array nor an error object`,
      );
    }
  }

  const items = expectArray(rows, `${BIYING_ALL_QUOTE_ENDPOINT_ID} quotes`);
  const bySymbol = new Map<string, BiyingAllQuote>();
  let skipped = 0;
  for (const item of items) {
    const parsed = parseBiyingAllQuoteRow(item);
    if (parsed === undefined) {
      skipped += 1;
      continue;
    }
    bySymbol.set(parsed.symbol, parsed);
  }
  return {
    quotes: [...bySymbol.values()],
    received: items.length,
    ...(skipped === 0 ? {} : { skipped }),
  };
}

async function readBiyingAllQuotes(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  const record = asRecord(payload);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_ALL_QUOTE_ENDPOINT_ID);
  return payload;
}

export type CreateBiyingAllQuoteEndpointOptions = BiyingCredentialOptions;

/** Build the whole-market snapshot endpoint. */
export function createBiyingAllQuoteEndpoint(
  options: CreateBiyingAllQuoteEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_ALL_QUOTE_ENDPOINT_ID,
    title: "全市场实时快照（必盈数据 real/all，含总市值/流通市值）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_ALL_QUOTE_URL,
    params,
    sampleParams: {},
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 30,
    authRequired: true,
    tier: "probation",
    capability: "quote.all.cn",
    vendor: "biying",
    notes:
      "必盈数据全市场实时快照（licence 在 URL 路径：all.biyingapi.com/hsrl/real/all/{licence}；" +
      "实测 2026-12-06 HTTP 200 / 1.6 MB / 5,930 行，**一次请求覆盖全市场**）。" +
      "字段：dm 代码、p 最新价、pc 涨跌幅(%)、ud 涨跌额、v 成交量(**万手**)、cje 成交额(元)、" +
      "sz **总市值(元)**、lt **流通市值(元)**、yc 前收、o/h/l、t 打印时间。" +
      "**本端点是全市场唯一一次性给出市值的来源**：本地 instruments.shares_outstanding 只有 20/289 有值，" +
      "无法给市场地图定尺寸。volume 取 v×1,000,000（股）：厂商文档把 v 标成「手」，但实测 600519 " +
      "cje÷p≈5.72M 股、v=5.75 万手×10^6=5.75M 股，按「手」只有 575 股，不可能；**按实测换算**。" +
      "响应无 jys 字段，交易所由 6 位码推断（600519→.SH、000001→.SZ、920826→.BJ）。" +
      "sz/lt 缺失时**省略而不是填 0**（0 市值会把热力图方块压没）；坏行丢弃并计入 skipped，" +
      "received 是厂商原始行数以便区分「市场小」与「丢行」。缓存 30s（1.6MB 载荷，市值随价格变）。" +
      "选股器使用的 hs/zf/pe/sjl/lb/zdf60/zdfnc 也一并归一化为 optional 字段：turnoverRate=hs/100、" +
      "amplitude=zf/100、pb=sjl、volumeRatio=lb、pct60=zdf60/100、pctYtd=zdfnc/100，**缺失一律省略、绝不填 0**" +
      "（选股器把缺失值视为「不参与该条件」，0 会被当成真实值）。" +
      "无 fallbacks：没有第二个源能一次给出全市场，伪 fallback 会退化成 N 次请求。",
    buildRequest: () => {
      const key = requireBiyingKey(resolveKey, BIYING_ALL_QUOTE_ENDPOINT_ID);
      return {
        url: `${BIYING_ALL_QUOTE_URL}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingAllQuotes,
    parse: parseBiyingAllQuotes,
    rows: (data) => {
      const record = asRecord(data);
      const quotes = record?.quotes;
      return Array.isArray(quotes) ? quotes.length : 0;
    },
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingAllQuoteEndpoint: EndpointDefinition = createBiyingAllQuoteEndpoint();
