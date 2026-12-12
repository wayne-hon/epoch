import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import { toBiyingPoolSymbol } from "./equity.pools-biying";
import { parseBiyingClock } from "./equity.quote-biying";
import { asRecord, expectArray, RESEARCH_USER_AGENT, toFiniteNumber } from "./shared";

/**
 * Real-time A-share snapshot for **one to twenty** symbols from Biying
 * (必盈数据) `GET /hsrl/ssjy_more/{licence}?stock_codes=code1,code2,...`.
 *
 * Contract (live probe 2026-12-06; see `docs/subsystems/biying.md`):
 * - **one upstream request for the whole batch** — the licence buys one quota
 *   unit per call regardless of how many codes it carries, which is the whole
 *   point of this endpoint. It must never be split into N single-symbol calls;
 * - `stock_codes` is a **comma-separated list of bare six-digit codes**
 *   (`600519,000001`). Measured: a suffixed code is answered with a per-row
 *   `{ error: ... }` while the bare code of the same symbol returns data, so
 *   `buildRequest` strips `.SH`/`.SZ`/`.BJ` before sending. The vendor's own
 *   SDK documentation says the same ("传给 stock_ssjy_more 前要去掉后缀");
 * - the licence is a **path** segment (see the daily endpoint): a request URL is
 *   a secret and nothing in this layer logs or echoes one;
 * - the body is a **bare JSON array**, one object per requested code. The
 *   vendor signals a bad/unquoted code **inside** the array as
 *   `{ error: "不存在 000300的数据，请检查股票代码是否正确" }` rather than by
 *   failing the request, so a batch is partially usable and error rows must be
 *   dropped *and counted*, never turned into an HTTP failure;
 * - row fields (live fixtures in the tests): `dm 代码`, `p 最新价`,
 *   `yc 前收盘价`, `ud 涨跌额`, `pc 涨跌幅(%)`, `o/h/l`, `cje 成交额(元)`,
 *   `v 成交总量(手)`, `pv 原始成交总量(股)`, `t 更新时间`, `zf 振幅(%)`,
 *   `pe 市盈率`, `pb_ratio 市净率`, `tr`（厂商文档写“换手率”，但实测与单标的
 *   快照的 `hs` 不一致，见 notes——本端点不映射它）;
 * - `pv` is the **exact share count** (`5_751_546` for 600519) while `v × 100`
 *   is the same quantity rounded to lots (`57_515 手 × 100 = 5_751_500`), so
 *   `volume` prefers `pv` and falls back to `v × 100` when `pv` is absent; both
 *   are 股 in the normalised payload. `amount` is `cje` in 元.
 *
 * Normalised shape: `{ quotes: [{ symbol, price, prevClose, change,
 * changePercent, open?, high?, low?, volume, amount, time }], skipped? }`.
 * `changePercent` is a **ratio** (`0.018855` = +1.89%; vendor `pc / 100`),
 * matching the platform convention. `time` is the vendor clock as ISO-8601 with
 * the `+08:00` exchange offset. A row missing a usable symbol, price, previous
 * close, volume, amount or clock is dropped (counted in `skipped`), the same
 * way a per-symbol vendor error row is; a completely unusable body (non-array,
 * or a 200-OK `{ code, message }` error object) is a classified failure.
 *
 * `tier: "probation"`, `cacheTtlSec: 1` (realtime snapshot; the interface-layer
 * cache also coalesces simultaneous identical batches) and **no `fallbacks`**:
 * no other registered source serves `quote.batch.cn` yet, and inventing one
 * would silently turn a batch call into N single-symbol calls.
 */

export const BIYING_BATCH_QUOTE_PATH = "/hsrl/ssjy_more";
export const BIYING_BATCH_QUOTE_URL = `${BIYING_BASE_URL}${BIYING_BATCH_QUOTE_PATH}`;
export const BIYING_BATCH_QUOTE_ENDPOINT_ID = "cn.quote.batch_biying";
/** Vendor cap: one request carries at most this many codes. */
export const BIYING_BATCH_QUOTE_MAX_SYMBOLS = 20;
/** Vendor `v` is in 手 (lots); the platform stores 股, so ×100 when `pv` is absent. */
export const BIYING_BATCH_QUOTE_VOLUME_MULTIPLIER = 100;

const A_SHARE_SYMBOL = /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i;

const params = z.object({
  /**
   * One to twenty A-share symbols. `600519` and `600519.SH` are both accepted;
   * duplicates are de-duplicated before the single upstream request.
   */
  symbols: z
    .array(
      z
        .string()
        .regex(
          A_SHARE_SYMBOL,
          'symbol must look like "600519", "600519.SH" or "000001.SZ" (A-share only)',
        ),
    )
    .min(1, "at least one symbol is required")
    .max(
      BIYING_BATCH_QUOTE_MAX_SYMBOLS,
      `at most ${BIYING_BATCH_QUOTE_MAX_SYMBOLS} symbols per batch request`,
    ),
});

const quote = z.object({
  /** Platform symbol with the exchange suffix recovered from the vendor `dm`. */
  symbol: z.string().min(1),
  /** Latest trade price (raw/unadjusted, CNY). */
  price: z.number().nonnegative(),
  /** Previous close (raw, CNY). */
  prevClose: z.number().nonnegative(),
  /** `price − prevClose` (CNY), or the vendor `ud` when it prints one. */
  change: z.number(),
  /** Ratio vs previous close (`0.018855` = +1.89%), matching the platform. */
  changePercent: z.number(),
  /** Session open (raw, CNY); omitted when the vendor cell is unusable. */
  open: z.number().nonnegative().optional(),
  /** Session high (raw, CNY); omitted when the vendor cell is unusable. */
  high: z.number().nonnegative().optional(),
  /** Session low (raw, CNY); omitted when the vendor cell is unusable. */
  low: z.number().nonnegative().optional(),
  /** Traded volume in 股 (vendor `pv`, else `v` 手 × 100). */
  volume: z.number().nonnegative(),
  /** Turnover in 元 (CNY). */
  amount: z.number().nonnegative(),
  /** Vendor clock as ISO-8601 with the `+08:00` exchange offset. */
  time: z.iso.datetime({ offset: true }),
});

const response = z.object({
  quotes: z.array(quote).max(BIYING_BATCH_QUOTE_MAX_SYMBOLS),
  /** Payload rows dropped: per-symbol vendor errors and unusable rows. */
  skipped: z.number().int().nonnegative().optional(),
});

export type BiyingBatchQuote = z.infer<typeof quote>;
export type BiyingBatchQuoteBody = z.infer<typeof response>;

/**
 * Platform symbol → the vendor's bare six-digit code.
 *
 * The market suffix is a platform convention; `ssjy_more` keys on the bare code
 * (measured: `600519.SH` inside `stock_codes` is answered with an error row).
 */
export function toBiyingBatchCode(symbol: string): string {
  const match = /^(\d{6})(?:\.(?:SH|SZ|BJ))?$/i.exec(symbol.trim());
  const code = match?.[1];
  if (code === undefined) {
    throw new Error(
      `Cannot map "${symbol}" to a Biying batch code; expected "600519", "600519.SH" or "000001.SZ".`,
    );
  }
  return code;
}

/** De-duplicated vendor code list, preserving the caller's order. */
export function toBiyingBatchCodes(symbols: readonly string[]): string[] {
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const symbol of symbols) {
    const code = toBiyingBatchCode(symbol);
    if (seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes;
}

/** Optional non-negative cell: omitted (not zero-filled) when unusable. */
function optionalNonNegative(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined || parsed < 0 ? undefined : parsed;
}

/**
 * One vendor row → the normalised quote; `undefined` when the row is unusable.
 *
 * A `{ error }` row is the vendor's per-symbol "not a stock / not covered"
 * answer and is treated exactly like a malformed row: dropped and counted.
 */
export function parseBiyingBatchQuoteRow(raw: unknown): BiyingBatchQuote | undefined {
  const row = asRecord(raw);
  if (row === undefined || row.error !== undefined) return undefined;

  const symbol = toBiyingPoolSymbol(row.dm);
  if (symbol === undefined) return undefined;

  const price = toFiniteNumber(row.p);
  if (price === undefined || price <= 0) return undefined;
  const prevClose = toFiniteNumber(row.yc);
  if (prevClose === undefined || prevClose < 0) return undefined;

  const rawChange = toFiniteNumber(row.ud);
  const change = rawChange ?? price - prevClose;
  const rawPercent = toFiniteNumber(row.pc);
  const changePercent =
    rawPercent !== undefined ? rawPercent / 100 : prevClose > 0 ? change / prevClose : 0;

  // `pv` is the exact share count; `v` is 手 and only multiplies by 100 when the
  // vendor omits `pv` (never mix the two: they differ by rounding).
  const shares = toFiniteNumber(row.pv);
  const lots = toFiniteNumber(row.v);
  let volume: number | undefined;
  if (shares !== undefined && shares >= 0) volume = Math.round(shares);
  else if (lots !== undefined && lots >= 0) {
    volume = Math.round(lots * BIYING_BATCH_QUOTE_VOLUME_MULTIPLIER);
  }
  if (volume === undefined) return undefined;

  const amount = optionalNonNegative(row.cje);
  if (amount === undefined) return undefined;

  const clock = parseBiyingClock(row.t);
  if (clock.date === undefined || clock.time === undefined) return undefined;

  const open = optionalNonNegative(row.o);
  const high = optionalNonNegative(row.h);
  const low = optionalNonNegative(row.l);

  return {
    symbol,
    price,
    prevClose,
    change,
    changePercent,
    ...(open === undefined ? {} : { open }),
    ...(high === undefined ? {} : { high }),
    ...(low === undefined ? {} : { low }),
    volume,
    amount,
    time: `${clock.date}T${clock.time}+08:00`,
  };
}

/**
 * Parse the vendor's bare array (or a body-level error object) into quotes.
 *
 * Error rows, unusable rows and duplicate symbols are dropped with a count; the
 * last occurrence of a symbol wins. An empty `quotes` array is a legitimate
 * answer here (e.g. every requested code is an index or delisted) — the API
 * layer turns "no quotes" into `status: "unavailable"`, while this layer keeps
 * the evidence (`skipped`) instead of throwing a decode error.
 */
export function parseBiyingBatchQuotes(raw: unknown): BiyingBatchQuoteBody {
  if (Array.isArray(raw)) return collectBiyingBatchQuotes(raw);

  const record = asRecord(raw);
  if (record !== undefined) {
    assertNoBiyingEnvelopeError(record, BIYING_BATCH_QUOTE_ENDPOINT_ID);
    // Tolerate a defensive `{ data: [...] }` wrapper even though the vendor
    // serves a bare array today.
    if (Array.isArray(record.data)) return collectBiyingBatchQuotes(record.data);
  }
  throw new Error(
    `${BIYING_BATCH_QUOTE_ENDPOINT_ID} body is neither a JSON array nor an error object`,
  );
}

function collectBiyingBatchQuotes(rows: readonly unknown[]): BiyingBatchQuoteBody {
  const items = expectArray(rows, `${BIYING_BATCH_QUOTE_ENDPOINT_ID} quotes`);
  const bySymbol = new Map<string, BiyingBatchQuote>();
  let skipped = 0;
  for (const item of items) {
    const parsed = parseBiyingBatchQuoteRow(item);
    if (parsed === undefined) {
      skipped += 1;
      continue;
    }
    bySymbol.set(parsed.symbol, parsed);
  }
  return {
    quotes: [...bySymbol.values()],
    ...(skipped === 0 ? {} : { skipped }),
  };
}

async function readBiyingBatchQuotes(fetchResponse: FetchResponseLike): Promise<unknown> {
  const payload = await fetchResponse.json();
  // A 200-OK body that is actually the vendor's `{ code, message }` error object
  // must surface as its classified error, not as "unexpected shape".
  const record = asRecord(payload);
  if (record !== undefined) assertNoBiyingEnvelopeError(record, BIYING_BATCH_QUOTE_ENDPOINT_ID);
  return payload;
}

export type CreateBiyingBatchQuoteEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying multi-symbol quote endpoint.
 *
 * One request per call — the vendor charges the batch as a single quota unit, so
 * splitting the codes would defeat the endpoint's purpose *and* multiply the
 * host-governor cost. Missing credentials are handled exactly like the other
 * Biying endpoints: `requiresEnv` excludes the vendor at capability resolution,
 * and `buildRequest` refuses before any transport call for a direct invocation.
 */
export function createBiyingBatchQuoteEndpoint(
  options: CreateBiyingBatchQuoteEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_BATCH_QUOTE_ENDPOINT_ID,
    title: "多股实时快照（必盈数据 ssjy_more，一次 ≤20 只）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_BATCH_QUOTE_URL,
    params,
    sampleParams: { symbols: ["600519.SH", "000001.SZ"] },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 1,
    authRequired: true,
    tier: "probation",
    capability: "quote.batch.cn",
    vendor: "biying",
    notes:
      "必盈数据实时多股（licence 在 URL 路径：/hsrl/ssjy_more/{licence}?stock_codes=…；**一次请求 ≤20 只、只计 1 次额度，不拆成 N 次**）。" +
      "**stock_codes 用裸 6 位码**：实测 2026-12-06 混发 `600519.SH,000001` 时，带后缀的行返回 {error:…}、裸码 000001 正常返回数据；厂商 SDK 文档亦写明「传给 stock_ssjy_more 前要去掉后缀」，故 buildRequest 去掉 .SH/.SZ/.BJ。" +
      "响应是裸 JSON 数组，每行一只；**单只错误在数组内以 {error:'不存在 …的数据'} 表达**（如 000300 指数），因此批量是部分可用的：错误行/坏行丢弃并计入 skipped，绝不整批 500；只有非数组或 200+{code,message} 信封才是整批错误。重复 dm 去重后者胜出，输出 quotes 顺序 = 厂商返回顺序（API 层按请求顺序重排）。" +
      "字段：dm/p/yc/ud/pc/o/h/l/cje/v/pv/t/zf/pe/pb_ratio/tr。**pv=原始成交总量（股）是精确股数**（实测 600519 pv=5,751,546，恰等于 v 57,515 手 ×100 的取整值），故 volume 优先取 pv、缺失才用 v×100；amount=cje（元）；pc 是百分数 → changePercent=pc/100（比率口径）；ud 缺失时用 p−yc 推导。" +
      "t='YYYY-MM-DD HH:mm:ss'（交易所本地）→ time=ISO-8601(+08:00)。" +
      "**tr 不映射**：厂商文档把 tr 标成换手率，但实测 600519 tr=0.24 而单标的 ssjy 同场 hs=0.46（pv/总股本≈0.46%），两者对不上，宁缺勿错；需要换手率请用单标的 cn.equity.quote_biying。pe/pb_ratio/zf 也未纳入统一 quote 形状（本能力只承诺价格/成交量/成交额/时钟）。" +
      "缓存 1s（实时场景，接口层同时合流并发同参请求）；tier=probation；capability=quote.batch.cn（新能力）；不带 fallbacks：当前没有第二个批量源，且伪 fallback 会把 1 次请求退化为 N 次单标的请求。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_BATCH_QUOTE_ENDPOINT_ID);
      const codes = toBiyingBatchCodes((values.symbols as string[] | undefined) ?? []);
      const query = new URLSearchParams({ stock_codes: codes.join(",") });
      return {
        url: `${BIYING_BATCH_QUOTE_URL}/${key}?${query.toString()}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingBatchQuotes,
    parse: parseBiyingBatchQuotes,
    // `quotes` is not one of `countRows`' conventional keys; report its actual
    // size so the probe sweep records a meaningful row count.
    rows: (data) => {
      const record = asRecord(data);
      const quotes = record?.quotes;
      return Array.isArray(quotes) ? quotes.length : 0;
    },
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingBatchQuoteEndpoint: EndpointDefinition = createBiyingBatchQuoteEndpoint();
