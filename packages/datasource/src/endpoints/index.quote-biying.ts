import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { DatasourceError } from "../errors";
import type { FetchResponseLike } from "../transport";
import {
  assertNoBiyingEnvelopeError,
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  biyingSymbolFromResponseUrl,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import { parseBiyingClock } from "./equity.quote-biying";
import { toBiyingIndexCode } from "./index.daily-biying";
import { expectRecord, RESEARCH_USER_AGENT, toFiniteNumber, toTrimmedString } from "./shared";

/**
 * Real-time A-share index snapshot from Biying (必盈数据)
 * `GET /hsindex/real/time/{code}.{market}/{licence}`.
 *
 * Contract (live probe 2026-12-06; see `docs/subsystems/biying.md`):
 * - one index per request; the licence is a **path** segment (like every other
 *   Biying endpoint), so a request URL is a secret and nothing here logs it;
 * - index codes need their exchange (`000001.SH`, `399001.SZ`), exactly like
 *   `cn.index.daily_biying` and `cn.index.quote.tencent`: a bare six-digit code
 *   is ambiguous and is refused rather than guessed;
 * - the body is a **bare JSON object**: `{ ud 涨跌额, pc 涨跌幅(%), zf 振幅(%),
 *   p 现价, o 开盘, h 最高, l 最低, yc 前收, cje 成交额(元), v 成交量, pv 原始
 *   成交量, t: "YYYY-MM-DD HH:mm:ss" }`;
 * - **the vendor's `v`/`pv` index volume cells are inconsistent across
 *   exchanges.** Live probes on 2026-12-06: SSE indices print `pv == v` with
 *   `v` in 手 (000001.SH `v=pv=538_890_760`, `cje=934_160_268_200` →
 *   `cje/(v×100) ≈ 17.33 元/股`; 000300.SH `pv/v=1`,
 *   `cje/(v×100) ≈ 26.07`), while SZSE indices print `pv ≈ v × 100` with `pv`
 *   already in 股 (399001.SZ `v=710_847_894, pv=71_084_789_361`,
 *   `cje/pv ≈ 15.32`; 399006.SZ `pv/v=100`, `cje/pv ≈ 23.71`). Treating SH's
 *   `pv` as shares would imply a 1733 元/股 basket, and treating SZ's `v` as
 *   shares a 1532 元/股 one: both impossible. The normalised `volume` therefore
 *   trusts `pv` as an exact share count only when `pv ≥ v × 50`, and otherwise
 *   uses `v × 100` (股). Both SH and SZ agree that `v` is 手 — Tencent's
 *   `sh000001`/`sz399001` lines print the same numbers in their 成交量(手) cell;
 * - the payload carries no symbol, so it is recovered from the request URL when
 *   the transport exposes it and omitted otherwise rather than guessed.
 *
 * Normalised shape: `{ symbol?, price, prevClose, change, changePercent,
 * open?, high?, low?, volume?, amount?, time }`. `changePercent` is a **ratio**
 * (`-0.012372` = −1.2372%, vendor `pc / 100`), matching the platform convention.
 * `time` is the vendor clock as ISO-8601 with the `+08:00` exchange offset and is
 * **required**: a realtime snapshot without a print clock cannot claim freshness,
 * so an unusable `t` is a decode failure rather than a silently undated quote.
 *
 * The endpoint declares `fallbacks: ["cn.index.quote.tencent"]`: the richer
 * licensed feed heads `index.quote.cn` when a licence is configured, and the
 * certified Tencent line remains the declared spare (it prints price /
 * prevClose / open / high / low but no clock, so consumers treat a Tencent-only
 * answer as a cached snapshot). Without `BY_API_KEY` the vendor is excluded at
 * capability resolution and the chain is exactly what it was before this
 * endpoint existed.
 *
 * `tier: "probation"`, `cacheTtlSec: 2` (the platform's realtime freshness
 * contract), no invented fallback beyond the one named above.
 */

export const BIYING_INDEX_QUOTE_PATH = "/hsindex/real/time";
export const BIYING_INDEX_QUOTE_URL = `${BIYING_BASE_URL}${BIYING_INDEX_QUOTE_PATH}`;
export const BIYING_INDEX_QUOTE_ENDPOINT_ID = "cn.index.quote_biying";
/**
 * Index volume multiplier applied to `v` (手 → 股); `pv` is only used directly
 * when it is already a share count (`pv ≥ v × 50`, the SZSE shape).
 */
export const BIYING_INDEX_QUOTE_VOLUME_MULTIPLIER = 100;

const CLOCK_TIME = /^\d{2}:\d{2}:\d{2}$/;

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}\.(?:SH|SZ)$/i,
      'index symbols need an exchange: "000001.SH" or "399001.SZ" (a bare code is ambiguous)',
    ),
});

const response = z.object({
  /** Recovered from the request URL when the transport exposes it; never invented. */
  symbol: z.string().min(1).optional(),
  /** Latest index level. */
  price: z.number().nonnegative(),
  /** Previous close. */
  prevClose: z.number().nonnegative(),
  /** `price − prevClose`, or the vendor `ud` when it prints one. */
  change: z.number(),
  /** Ratio vs previous close (`-0.012372` = −1.2372%), matching the platform. */
  changePercent: z.number(),
  /** Session open; omitted when the vendor cell is unusable. */
  open: z.number().nonnegative().optional(),
  /** Session high; omitted when the vendor cell is unusable. */
  high: z.number().nonnegative().optional(),
  /** Session low; omitted when the vendor cell is unusable. */
  low: z.number().nonnegative().optional(),
  /** Traded volume in 股 (`(pv ?? v) × 100`); omitted when both cells are unusable. */
  volume: z.number().nonnegative().optional(),
  /** Turnover in 元 (vendor `cje`); omitted when the cell is unusable. */
  amount: z.number().nonnegative().optional(),
  /** Vendor print clock, ISO-8601 with the `+08:00` exchange offset. */
  time: z.iso.datetime({ offset: true }),
});

export type BiyingIndexQuote = z.infer<typeof response>;

/** `read` output: the vendor object plus the symbol recovered from the URL. */
export interface BiyingIndexQuoteBody {
  symbol?: string;
  /** Raw vendor object (validated by `parse`). */
  payload: unknown;
}

/** Optional non-negative cell: omitted (not zero-filled) when unusable. */
function optionalNonNegative(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value);
  return parsed === undefined || parsed < 0 ? undefined : parsed;
}

/**
 * One vendor object → the normalised index quote.
 *
 * A missing/non-numeric `p` or `yc` is a decode failure (a quote without a
 * price is not a quote), and so is an unusable clock. Optional cells are omitted
 * rather than fabricated. A body-level vendor error object is mapped through the
 * shared Biying error classifier so an invalid licence stays `upstream_blocked`.
 */
export function parseBiyingIndexQuote(raw: unknown): BiyingIndexQuote {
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

  const quote = expectRecord(payload, `${BIYING_INDEX_QUOTE_ENDPOINT_ID} body`);
  assertNoBiyingEnvelopeError(quote, BIYING_INDEX_QUOTE_ENDPOINT_ID);

  const price = toFiniteNumber(quote.p);
  const prevClose = toFiniteNumber(quote.yc);
  if (price === undefined || price < 0) {
    throw new DatasourceError(
      "decode_error",
      `${BIYING_INDEX_QUOTE_ENDPOINT_ID} snapshot has no usable "p" (price) cell`,
    );
  }
  if (prevClose === undefined || prevClose < 0) {
    throw new DatasourceError(
      "decode_error",
      `${BIYING_INDEX_QUOTE_ENDPOINT_ID} snapshot has no usable "yc" (previous close) cell`,
    );
  }

  const rawChange = toFiniteNumber(quote.ud);
  const change = rawChange ?? price - prevClose;
  const rawPercent = toFiniteNumber(quote.pc);
  const changePercent =
    rawPercent !== undefined ? rawPercent / 100 : prevClose > 0 ? change / prevClose : 0;

  // The vendor's index volume cells are NOT consistent across exchanges: SSE
  // indices print `pv == v` (both 手), while SZSE indices print `pv ≈ v × 100`
  // (pv = 股, v = 手). Verified live on 2026-12-06 against the amount/level
  // implied average price: 000001.SH and 000300.SH only make sense as 手
  // (cje/(v×100) ≈ 17.33 / 26.07 元/股), 399001.SZ and 399006.SZ only as 股 in
  // pv (cje/pv ≈ 15.32 / 23.71 元/股). So `pv` is trusted as an exact share
  // count only when it is ~100× `v`; otherwise `v` (手) × 100 is the answer.
  // With no `v` at all, `pv` is treated as shares (the stock-feed convention).
  const lots = toFiniteNumber(quote.v);
  const rawShares = toFiniteNumber(quote.pv);
  let volume: number | undefined;
  if (lots !== undefined && lots >= 0) {
    const pvIsShares = rawShares !== undefined && rawShares >= lots * 50;
    volume = Math.round(pvIsShares ? rawShares : lots * BIYING_INDEX_QUOTE_VOLUME_MULTIPLIER);
  } else if (rawShares !== undefined && rawShares >= 0) {
    volume = Math.round(rawShares);
  } else {
    volume = undefined;
  }
  const amount = optionalNonNegative(quote.cje);

  const clock = parseBiyingClock(quote.t);
  if (clock.date === undefined || clock.time === undefined || clock.timestamp === undefined) {
    throw new DatasourceError(
      "decode_error",
      `${BIYING_INDEX_QUOTE_ENDPOINT_ID} snapshot has no usable "t" (print clock); a realtime quote must carry its vendor timestamp`,
    );
  }
  if (!CLOCK_TIME.test(clock.time)) {
    throw new DatasourceError(
      "decode_error",
      `${BIYING_INDEX_QUOTE_ENDPOINT_ID} snapshot clock is malformed`,
    );
  }

  const open = optionalNonNegative(quote.o);
  const high = optionalNonNegative(quote.h);
  const low = optionalNonNegative(quote.l);

  return {
    ...(symbol === undefined ? {} : { symbol }),
    price,
    prevClose,
    change,
    changePercent,
    ...(open === undefined ? {} : { open }),
    ...(high === undefined ? {} : { high }),
    ...(low === undefined ? {} : { low }),
    ...(volume === undefined ? {} : { volume }),
    ...(amount === undefined ? {} : { amount }),
    // The exchange-local wall clock keeps the +08:00 offset instead of a UTC
    // instant, matching the batch quote contract.
    time: `${clock.date}T${clock.time}+08:00`,
  };
}

async function readBiyingIndexQuote(
  fetchResponse: FetchResponseLike,
): Promise<BiyingIndexQuoteBody> {
  const payload = await fetchResponse.json();
  const symbol = biyingSymbolFromResponseUrl(fetchResponse);
  return symbol === undefined ? { payload } : { symbol, payload };
}

export type CreateBiyingIndexQuoteEndpointOptions = BiyingCredentialOptions;

/**
 * Build the Biying realtime index quote endpoint.
 *
 * The credential is resolved per request through the shared late-bound resolver,
 * so the built-in instance works after `loadRootEnv()` reads `.epoch/secret.json`
 * at server start, while tests inject a deterministic fixture key. A missing
 * licence fails in `buildRequest` as `invalid_request` before any transport call.
 */
export function createBiyingIndexQuoteEndpoint(
  options: CreateBiyingIndexQuoteEndpointOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_INDEX_QUOTE_ENDPOINT_ID,
    title: "指数实时快照（必盈数据 hsindex/real/time）",
    category: "index",
    provider: "biying",
    sourceUrl: BIYING_INDEX_QUOTE_URL,
    params,
    sampleParams: { symbol: "000001.SH" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 2,
    authRequired: true,
    tier: "probation",
    capability: "index.quote.cn",
    vendor: "biying",
    fallbacks: ["cn.index.quote.tencent"],
    notes:
      "必盈数据指数实时快照（licence 在 URL 路径：/hsindex/real/time/{code}.{market}/{licence}；本层不打印 URL，错误不回显 licence）。" +
      'symbol 必须带交易所（"000001.SH" / "399001.SZ"）：指数裸 6 位在沪深之间歧义，按参数错误拒绝而不是猜。' +
      "响应是裸 JSON 对象：p 现价 / yc 前收 / ud 涨跌额 / pc 涨跌幅(%) / o/h/l / cje 成交额(元) / v,pv 成交量 / t 厂商时钟。" +
      "**v/pv 的单位在交易所之间不一致**（2026-12-06 实测）：沪市指数 pv==v 且 v 是手（000001.SH v=pv=538,890,760、cje=934,160,268,200 → cje/(v×100)≈17.33 元/股；000300.SH pv/v=1、cje/(v×100)≈26.07），深市指数 pv≈v×100 且 pv 是股（399001.SZ v=710,847,894、pv=71,084,789,361 → cje/pv≈15.32；399006.SZ pv/v=100、cje/pv≈23.71）。把沪市 pv 当股会得到 1733 元/股、把深市 v 当股会得到 1532 元/股，均不可能；故 volume 仅在 pv ≥ v×50 时直接采用 pv（精确股数），否则用 v×100（手→股）；无 v 时按股票接口惯例把 pv 当股。Tencent 的 sh000001/sz399001 成交量(手)格与 v 同值，佐证 v 是手。" +
      "pc 是百分数 → changePercent=pc/100（比率口径）；ud 缺失时用 p−yc 推导，pc 缺失时用 change/yc 推导；t 必须可用，否则 decode_error（实时报价不能没有打印时钟）→ time=ISO-8601(+08:00)。" +
      "o/h/l/cje 缺失时省略字段，不伪造 0；响应无 symbol，从 Response.url 回填（无 URL 时省略）。" +
      "capability=index.quote.cn；**声明 fallbacks=[cn.index.quote.tencent]**：有 licence 时本端点作为能力链首（信息更全：带时钟/成交量/成交额），腾讯免费行是声明的备用（只有价格/前收/开高低、无时钟，消费方按缓存快照处理）；无 BY_API_KEY 时厂商在能力解析期被排除，链首仍是腾讯，未配置密钥的安装行为与接入前一致。" +
      "tier=probation；缓存 2s（实时口径）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_INDEX_QUOTE_ENDPOINT_ID);
      return {
        url: `${BIYING_INDEX_QUOTE_URL}/${toBiyingIndexCode(String(values.symbol))}/${key}`,
        headers: {
          Accept: "application/json",
          "User-Agent": RESEARCH_USER_AGENT,
        },
      };
    },
    read: readBiyingIndexQuote,
    parse: parseBiyingIndexQuote,
  });
}

/** Built-in instance, configured from the process environment at request time. */
export const biyingIndexQuoteEndpoint: EndpointDefinition = createBiyingIndexQuoteEndpoint();
