import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  createFuyaoKeyResolver,
  FUYAO_BASE_URL,
  type FuyaoCredentialOptions,
  fromFuyaoThscode,
  parseFuyaoEnvelope,
  requireFuyaoKey,
  toFuyaoThscode,
} from "./equity.daily-fuyao";
import { expectArray, RESEARCH_USER_AGENT, toFiniteNumber, toTrimmedString } from "./shared";

/**
 * Real-time A-share quote snapshot from Fuyao `GET /api/a-share/prices/snapshot`.
 *
 * - one symbol per request though the vendor accepts a comma list (`thscodes`);
 *   this endpoint deliberately keeps the platform's single-symbol quote contract;
 * - envelope is HTTP 200 + `{ code, message, request_id?, data }`; `data` carries
 *   `timestamp` (ms, latest upstream valid time), `total` and `item[]`;
 * - `item[]` has `thscode`, `last_price`, `price_change`,
 *   `price_change_ratio_pct` (**percentage number**: `1.74` = +1.74%),
 *   `open_price`, `high_price`, `low_price`, `prev_price`, `volume` (股) and
 *   `turnover` (元). The snapshot carries **no security name** — this endpoint
 *   never invents one.
 *
 * Normalised shape: `{ symbol, price, prevClose, change, changePercent, open,
 * high, low, volume, amount, timestamp? }`. `changePercent` is a **ratio**
 * (`0.0174` = +1.74%), matching `QuoteSchema.changePercent` elsewhere in the
 * platform; the vendor's percentage is divided by 100. Prices are raw/unadjusted
 * for the current session, exactly like `cn.quote.sina` — never splice them onto
 * a forward-adjusted history without checking `usedId`.
 *
 * This endpoint declares no `fallbacks`: a fallback would re-root the
 * `quote.snapshot.cn` resolution order and could make Fuyao the default primary,
 * which the integration deliberately avoids. `VENDOR_PRIORITY=fuyao` (or a tier
 * pin) is the explicit opt-in.
 */

export const FUYAO_QUOTE_URL = `${FUYAO_BASE_URL}/api/a-share/prices/snapshot`;
export const FUYAO_QUOTE_ENDPOINT_ID = "cn.equity.quote_fuyao";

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
  /** Latest trade price (raw, CNY). */
  price: z.number().nonnegative(),
  /** Previous close (raw, CNY). */
  prevClose: z.number().nonnegative(),
  /** `price − prevClose` (CNY); derived when the vendor omits it. */
  change: z.number(),
  /** Ratio vs previous close (`0.0174` = +1.74%), matching `QuoteSchema`. */
  changePercent: z.number(),
  open: z.number().nonnegative(),
  high: z.number().nonnegative(),
  low: z.number().nonnegative(),
  /** Traded volume in 股 (shares). */
  volume: z.number().nonnegative(),
  /** Turnover in 元 (CNY). */
  amount: z.number().nonnegative(),
  /** Vendor data-ready instant (`data.timestamp`), ISO-8601 UTC. */
  timestamp: z.iso.datetime({ offset: true }).optional(),
});

export type FuyaoSnapshot = z.infer<typeof response>;

/**
 * Parse a snapshot envelope into the normalised quote.
 *
 * An envelope with `code=0` but no usable row (unknown/delisted symbol, or an
 * empty `item`) is a decode failure, not a 0.00 quote: fabricating a price is
 * worse than failing so the caller can fall back.
 */
export function parseFuyaoSnapshot(raw: unknown): FuyaoSnapshot {
  const data = parseFuyaoEnvelope(raw, FUYAO_QUOTE_ENDPOINT_ID);
  const items = expectArray(data.item, `${FUYAO_QUOTE_ENDPOINT_ID} .data.item`);
  // `item` may contain several rows only when the request asked for a list;
  // this endpoint sends one thscode, so the first usable object is the answer.
  const item = items.find(
    (candidate): candidate is Record<string, unknown> =>
      typeof candidate === "object" && candidate !== null && !Array.isArray(candidate),
  );
  if (item === undefined) {
    throw new Error(
      `${FUYAO_QUOTE_ENDPOINT_ID} returned no snapshot row (unknown symbol, suspended or empty payload)`,
    );
  }

  const thscode = toTrimmedString(item.thscode);
  const symbol = thscode === undefined ? undefined : fromFuyaoThscode(thscode);
  if (symbol === undefined) {
    throw new Error(`${FUYAO_QUOTE_ENDPOINT_ID} snapshot row has no usable thscode`);
  }

  const numbers = [
    "last_price",
    "prev_price",
    "open_price",
    "high_price",
    "low_price",
    "volume",
    "turnover",
  ].map((field) => toFiniteNumber(item[field]));
  if (numbers.some((value) => value === undefined)) {
    const missing = [
      "last_price",
      "prev_price",
      "open_price",
      "high_price",
      "low_price",
      "volume",
      "turnover",
    ]
      .filter((_field, index) => numbers[index] === undefined)
      .join(", ");
    throw new Error(`${FUYAO_QUOTE_ENDPOINT_ID} snapshot row has non-numeric fields: ${missing}`);
  }
  const [price, prevClose, open, high, low, volume, amount] = numbers as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  const rawChange = toFiniteNumber(item.price_change);
  const change = rawChange ?? price - prevClose;
  const rawRatioPct = toFiniteNumber(item.price_change_ratio_pct);
  const changePercent =
    rawRatioPct !== undefined ? rawRatioPct / 100 : prevClose > 0 ? change / prevClose : 0;

  const timestampMs = toFiniteNumber(data.timestamp);
  const timestamp =
    timestampMs !== undefined && Number.isSafeInteger(timestampMs) && timestampMs >= 0
      ? new Date(timestampMs).toISOString()
      : undefined;

  return {
    symbol,
    price,
    prevClose,
    change,
    changePercent,
    open,
    high,
    low,
    volume: Math.max(0, Math.round(volume)),
    amount: Math.max(0, amount),
    ...(timestamp === undefined ? {} : { timestamp }),
  };
}

export type CreateFuyaoQuoteEndpointOptions = FuyaoCredentialOptions;

/**
 * Build the Fuyao quote endpoint.
 *
 * `tier: "probation"` mirrors the daily endpoint: one measured probe, and a
 * missing key is handled by the vendor-level `requiresEnv` exclusion plus the
 * `buildRequest` credential gate instead of an import-time tier flip.
 */
export function createFuyaoQuoteEndpoint(
  options: CreateFuyaoQuoteEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createFuyaoKeyResolver(options);

  return defineEndpoint({
    id: FUYAO_QUOTE_ENDPOINT_ID,
    title: "个股实时快照（同花顺 Fuyao snapshot）",
    category: "equity",
    provider: "fuyao",
    sourceUrl: FUYAO_QUOTE_URL,
    params,
    sampleParams: { symbol: "600519.SH" },
    response,
    rateLimitClass: "vendor",
    // Realtime snapshot: the platform's quote freshness contract is ≤2s.
    cacheTtlSec: 2,
    authRequired: true,
    tier: "probation",
    capability: "quote.snapshot.cn",
    vendor: "fuyao",
    notes:
      "同花顺 Fuyao OpenAPI 快照（X-api-key；key 来自 .epoch/secret.json 的 FUYAO_API_KEY）。" +
      "thscodes 支持批量但本端点按平台单标的 quote 约定只查一个；响应无中文名（不伪造），price/prevClose/open/high/low/volume(股)/amount(元) 为当日实时值，" +
      "price_change_ratio_pct 除以 100 后作为 changePercent（比率口径，与 QuoteSchema 一致）；timestamp 取 data.timestamp（毫秒→ISO UTC）。" +
      "不复权：除权日前后不能直接拼历史前复权序列。未知/停牌代码由 code=3001 或空 item 表达，映射为 decode_error，不返回 0 价。" +
      "不带 fallbacks：声明 fallback 会改变 quote.snapshot.cn 的解析顺序；默认主源仍是 cn.quote.sina，用 VENDOR_PRIORITY=fuyao 切换。",
    buildRequest: (values) => {
      const key = requireFuyaoKey(resolveKey, FUYAO_QUOTE_ENDPOINT_ID);
      const query = new URLSearchParams({ thscodes: toFuyaoThscode(String(values.symbol)) });
      return {
        url: `${FUYAO_QUOTE_URL}?${query.toString()}`,
        headers: {
          "X-api-key": key,
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    parse: parseFuyaoSnapshot,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const fuyaoQuoteEndpoint: EndpointDefinition = createFuyaoQuoteEndpoint();
