import { z } from "zod";
import { defineEndpoint } from "../definition";
import type { FetchResponseLike } from "../transport";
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
 * Daily bars from Sina's `CN_MarketData.getKLineData` — the second spare tyre
 * behind `cn.equity.daily` → `cn.equity.daily_tx` while Eastmoney's push2his is
 * WAF-blocked.
 *
 * Request: `…/CN_MarketData.getKLineData?symbol=sh600519&scale=240&ma=no&datalen=N`
 * (`scale=240` = daily; `datalen` caps the tail, 640 measured working). Reply is
 * a bare JSON array `[{day, open, high, low, close, volume}]` with every value a
 * numeric **string**; volume is already in 股 (shares), unlike Tencent's 手.
 *
 * No adjustment parameter exists on this feed, so prices are **raw/unadjusted**:
 * they are not point-in-time either (splits/dividends show as gaps and history is
 * never restated), which is the opposite trade-off from Tencent qfq — the two
 * sources must not be mixed without checking `usedId`.
 *
 * The body carries no symbol, so the endpoint recovers it from the transport's
 * request URL when available (a real `Response.url`); under a narrow test double
 * the symbol is simply omitted instead of being invented.
 */

const SINA_KLINE_URL =
  "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData";
const SINA_REFERER = "https://finance.sina.com.cn/";
/** `datalen` cap measured on 2026-12-03 (640 bars = ~71KB). */
const MAX_LIMIT = 640;

const params = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ))?$/, 'symbol must look like "600519", "600519.SH" or "000001.SZ"'),
  /** Tail length requested as `datalen`. */
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(120),
});

const bar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  volume: z.number().nonnegative(),
});

const response = z.object({
  /** Recovered from the request URL when the transport exposes it; never invented. */
  symbol: z.string().min(1).optional(),
  bars: z.array(bar),
});

/** `read` output: the vendor rows plus the best-effort symbol from the request URL. */
interface SinaKlineBody {
  symbol?: string;
  rows: unknown;
}

/** `Response.url` is not part of the narrow transport contract; cast to read it. */
function symbolFromResponseUrl(response: FetchResponseLike): string | undefined {
  const url = (response as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    const vendor = new URL(url).searchParams.get("symbol");
    return vendor ? fromVendorSymbol(vendor) : undefined;
  } catch {
    return undefined;
  }
}

export const equityKlineSinaEndpoint = defineEndpoint({
  id: "cn.equity.kline_sina",
  title: "个股日线（新浪 getKLineData，不复权）",
  category: "equity",
  provider: "sina",
  sourceUrl: SINA_KLINE_URL,
  params,
  sampleParams: { symbol: "600519.SH", limit: 5 },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 60,
  authRequired: false,
  tier: "certified",
  notes:
    "新浪 getKLineData 日线（scale=240/ma=no）：**不复权**（该接口无复权参数，除权处是价格跳空，历史不做追溯重算），与腾讯 qfq 日线口径相反，跨源拼接前必须看 usedId。volume 单位**股**（腾讯 fqline 是手，×100 后口径才一致）；上游字段全是数值字符串，这里转 number；行按 day 升序去重、坏行丢弃、全坏才 decode_error；空数组返回 bars: []，`null`（未知代码/无历史）→ decode_error。datalen 上限实测 640（~71KB/640 根），与 cn.equity.daily_tx 的 count 上限对齐，便于作为它的第二备胎（fallback 会原样传 params，from/to 被 params 校验剥离）。上游 body 不含代码：symbol 由请求 URL 回读（真实 fetch 的 Response.url），测试替身无 URL 时省略该字段。2026-12-03 实测：600519 datalen=5 → 5 根（2026-11-27..2026-12-03，2026-12-03 收 1485.00/量 2,983,443 股），561 bytes、~132ms。",
  buildRequest: (values) => {
    const query = new URLSearchParams({
      symbol: tencentSymbol(String(values.symbol)),
      scale: "240",
      ma: "no",
      datalen: String(values.limit),
    });
    return {
      url: `${SINA_KLINE_URL}?${query.toString()}`,
      headers: upstreamHeaders(SINA_REFERER),
    };
  },
  read: async (fetchResponse) => {
    const rows = await fetchResponse.json();
    const symbol = symbolFromResponseUrl(fetchResponse);
    return { ...(symbol === undefined ? {} : { symbol }), rows } satisfies SinaKlineBody;
  },
  parse: (raw) => {
    const body = expectRecord(raw, "sina kline body");
    const symbol = toTrimmedString(body.symbol);
    const rowsRaw = body.rows;
    if (rowsRaw === null || rowsRaw === undefined) {
      throw new Error("sina kline returned null (unknown symbol or no history for the window)");
    }
    const rows = expectArray(rowsRaw, "sina kline rows");

    // Keyed by date: vendor order is not guaranteed, duplicate days collapse to
    // the later occurrence and a malformed row is dropped instead of poisoning
    // the whole series (same policy as cn.equity.daily_tx).
    const byDate = new Map<string, z.infer<typeof bar>>();
    let skipped = 0;
    for (const row of rows) {
      const record = expectRecord(row, "sina kline row");
      const date = toTrimmedString(record.day);
      const numbers = ["open", "high", "low", "close", "volume"].map((field) =>
        toFiniteNumber(record[field]),
      );
      if (
        !date ||
        !z.iso.date().safeParse(date).success ||
        numbers.some((value) => value === undefined)
      ) {
        skipped += 1;
        continue;
      }
      const [open, high, low, close, volume] = numbers as [number, number, number, number, number];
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
        // Shares already; `Math.round` only removes float noise.
        volume: Math.max(0, Math.round(volume)),
      });
    }

    if (byDate.size === 0 && rows.length > 0) {
      throw new Error(
        `sina kline returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
    return { ...(symbol === undefined ? {} : { symbol }), bars };
  },
});
