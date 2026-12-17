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
import { parseBiyingClock, snapshotShares } from "./equity.quote-biying";
import { asRecord, expectArray, RESEARCH_USER_AGENT, toFiniteNumber } from "./shared";

/** Full-market public snapshot, not broker ssjy/all. No single-symbol fan-out. */
export const BIYING_ALL_QUOTE_PATH = "/hsrl/real/all";
export const BIYING_ALL_QUOTE_URL = `${BIYING_ALL_BASE_URL}${BIYING_ALL_QUOTE_PATH}`;
export const BIYING_ALL_QUOTE_ENDPOINT_ID = "cn.quote.all_biying";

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
  /** Unit-checked volume in shares. */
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

  const amount = optionalNonNegative(row.cje);
  if (amount === undefined) return undefined;
  const volume = snapshotShares(toFiniteNumber(row.v), amount, price);
  if (volume === undefined) return undefined;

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
 * Duplicate symbols are quarantined;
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
  const duplicates = new Set<string>();

  for (const item of items) {
    const parsed = parseBiyingAllQuoteRow(item);
    if (parsed === undefined) {
      continue;
    }
    if (bySymbol.has(parsed.symbol)) duplicates.add(parsed.symbol);
    bySymbol.set(parsed.symbol, parsed);
  }
  for (const symbol of duplicates) bySymbol.delete(symbol);
  if (!bySymbol.size) throw new Error("No usable market quotes");
  const skipped = items.length - bySymbol.size;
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
      "全市场公开快照，VIP 域名，需对应授权；每分钟约 3 次，缓存 30 秒，不逐股回退。成交额元，v 在手、万手中按成交额与价格量级校验，成交量归一为股。冲突和重复代码计入 skipped；缺失市值不填零。",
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
