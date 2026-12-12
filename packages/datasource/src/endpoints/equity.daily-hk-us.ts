import { z } from "zod";
import { defineEndpoint } from "../definition";
import type { FetchResponseLike } from "../transport";
import {
  expectArray,
  expectRecord,
  hkStockCode,
  hkTicker,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
  usTicker,
} from "./shared";

/**
 * Daily bars for the two non-A-share markets, from the two free feeds that
 * answered a probe on 2026-12-05 while Eastmoney/Tencent's A-share `fqkline`
 * stayed WAF-sensitive:
 *
 * 1. `us.equity.daily_sina` — Sina `US_MinKService.getDailyK?symbol=AAPL`.
 *    Reply is a **bare JSON array** `[{d,o,h,l,c,v,a}]` with numeric strings,
 *    `d` = `YYYY-MM-DD` and `v` in shares. The endpoint ignores any window and
 *    always answers with the **full history** (measured: 944,682 B / ~10.5k
 *    bars for AAPL), so `limit` is applied here as a tail slice. Prices are
 *    **unadjusted** (no split/dividend restatement; 1984 AAPL still prints
 *    26.50) — never splice them with a qfq CN/HK series.
 *
 * 2. `hk.equity.daily_tx` — Tencent `hkfqkline` (the working HK sibling of the
 *    A-share `fqkline`). `param=hk00700,day,<from>,<to>,<count>,qfq`; reply is
 *    `{code,msg,data:{hk00700:{qfqday:[[date,open,close,high,low,volume,…]]}}}`.
 *    The vendor returns at most `count` rows **ending at `to`** (the window
 *    start only acts as a lower bound), which is why callers must chunk a long
 *    history into <=640-bar windows. Prices are forward-adjusted (`qfq`);
 *    volume is in shares (00700 2026-09-10: 22,333,165 ≈ the 17.9M share scale
 *    of its quote), not the A-share 手.
 *
 * Both endpoints normalise to `{ symbol, currency, timezone, bars }` with
 * ascending dates, duplicate dates collapsed (later row wins) and invalid rows
 * dropped into `skipped`. A vendor "no data" shape is a `decode_error`, never
 * an invented empty series.
 */

const SINA_US_DAILY_URL =
  "https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK";
const TENCENT_HK_DAILY_URL = "https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get";
const SINA_REFERER = "https://finance.sina.com.cn/";
const TENCENT_REFERER = "https://gu.qq.com/";
/**
 * US history is one unbounded payload; 12,000 bars covers every listing Sina
 * serves (measured AAPL ≈10.5k). `limit` only decides how much of the reply is
 * kept.
 */
const US_MAX_LIMIT = 12_000;
/** Tencent qfqkline returns at most `count` bars per request. */
const HK_MAX_LIMIT = 640;

const US_SYMBOL = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*$/, 'symbol must be a US ticker like "AAPL"');

const HK_SYMBOL = z
  .string()
  .trim()
  .regex(/^\d{1,5}(?:\.HK)?$/i, 'symbol must look like "00700", "0700.HK" or "700"');

export const usDailyBar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** Shares (Sina reports a share count, not a hand/lot count). */
  volume: z.number().nonnegative(),
});
export type UsDailyBar = z.infer<typeof usDailyBar>;

export const hkDailyBar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  /** Shares (measured: same scale as the Sina HK quote volume cell). */
  volume: z.number().nonnegative(),
});
export type HkDailyBar = z.infer<typeof hkDailyBar>;

const usDailyResponse = z.object({
  /** Recovered from the request URL; the vendor body carries only rows. */
  symbol: z.string().min(1).optional(),
  currency: z.literal("USD"),
  timezone: z.literal("America/New_York"),
  bars: z.array(usDailyBar),
  /** Rows the parser dropped (bad cells / duplicates collapsed). */
  skipped: z.number().int().nonnegative().optional(),
});

const hkDailyResponse = z.object({
  symbol: z.string().min(1),
  currency: z.literal("HKD"),
  timezone: z.literal("Asia/Hong_Kong"),
  bars: z.array(hkDailyBar),
  skipped: z.number().int().nonnegative().optional(),
});

/** `read` output for the US feed: the vendor rows plus the tail length asked for. */
interface SinaUsDailyBody {
  rows: unknown;
  limit?: number;
  symbol?: string;
}

function queryParam(response: FetchResponseLike, name: string): string | undefined {
  const url = (response as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).searchParams.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

export const equityDailyUsSinaEndpoint = defineEndpoint({
  id: "us.equity.daily_sina",
  title: "美股日线（新浪 US_MinKService.getDailyK，不复权）",
  category: "equity",
  provider: "sina",
  sourceUrl: `${SINA_US_DAILY_URL}?symbol=AAPL`,
  params: z.object({
    symbol: US_SYMBOL,
    /** Tail bars kept from the (always full-history) vendor reply. */
    limit: z.coerce.number().int().min(1).max(US_MAX_LIMIT).default(250),
  }),
  sampleParams: { symbol: "AAPL", limit: 5 },
  response: usDailyResponse,
  rateLimitClass: "none",
  cacheTtlSec: 60,
  authRequired: false,
  tier: "certified",
  notes:
    "新浪美股日线（US_MinKService.getDailyK?symbol=AAPL，需 Referer finance.sina.com.cn）：响应是**裸 JSON 数组** `[{d,o,h,l,c,v,a}]`（全数值字符串），无符号/无窗口参数——**每次都返回全部历史**（2026-12-05 实测 AAPL 944,682 B ≈10.5k 根，938ms），因此 `limit` 由本接口在解析后截取尾部（默认 250，上限 12000，够覆盖任何在售标的全历史）。**不复权**：拆股/分红不追溯，1984 年 AAPL 仍打印 26.50，不能与 qfq 序列拼接。volume 单位**股**（Sina 惯例）。行按 date 升序去重（同日后到者胜）、坏行丢弃计入 skipped，全坏才 decode_error；`[]` → bars: []。symbol 从请求 URL 回读（真实 fetch 的 Response.url；测试替身无 URL 时省略该字段）。currency=USD、timezone=America/New_York 是交易所口径，不是数据抓取时刻。",
  buildRequest: (values) => {
    const symbol = usTicker(String(values.symbol));
    const limit = Number(values.limit ?? 250);
    const query = new URLSearchParams({ symbol, limit: String(limit) });
    return {
      url: `${SINA_US_DAILY_URL}?${query.toString()}`,
      headers: upstreamHeaders(SINA_REFERER),
    };
  },
  read: async (fetchResponse) => {
    const rows = await fetchResponse.json();
    const symbolParam = queryParam(fetchResponse, "symbol");
    const limitParam = queryParam(fetchResponse, "limit");
    const limit = limitParam === undefined ? undefined : Number(limitParam);
    let symbol: string | undefined;
    if (symbolParam !== undefined) {
      try {
        symbol = usTicker(symbolParam);
      } catch {
        symbol = undefined;
      }
    }
    return {
      rows,
      ...(symbol === undefined ? {} : { symbol }),
      ...(limit === undefined || !Number.isFinite(limit) ? {} : { limit }),
    } satisfies SinaUsDailyBody;
  },
  parse: (raw) => {
    const body = expectRecord(raw, "sina us daily body");
    const rows = expectArray(body.rows, "sina us daily rows");
    if (rows.length === 0) {
      throw new Error("sina us daily returned an empty array (unknown ticker or no history)");
    }

    const byDate = new Map<string, UsDailyBar>();
    let skipped = 0;
    for (const row of rows) {
      const record = expectRecord(row, "sina us daily row");
      const date = toTrimmedString(record.d);
      const numbers = ["o", "h", "l", "c", "v"].map((field) => toFiniteNumber(record[field]));
      if (
        date === undefined ||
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
        volume: Math.max(0, Math.round(volume)),
      });
    }

    if (byDate.size === 0) {
      throw new Error(
        `sina us daily returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    const ascending = [...byDate.values()].sort((left, right) =>
      left.date.localeCompare(right.date),
    );
    const limit = Number(body.limit);
    const kept =
      Number.isFinite(limit) && limit > 0
        ? ascending.slice(Math.max(0, ascending.length - limit))
        : ascending;
    return {
      ...(typeof body.symbol === "string" ? { symbol: body.symbol } : {}),
      currency: "USD" as const,
      timezone: "America/New_York" as const,
      bars: kept,
      ...(skipped === 0 ? {} : { skipped }),
    };
  },
});

export const equityDailyHkTencentEndpoint = defineEndpoint({
  id: "hk.equity.daily_tx",
  title: "港股日线（腾讯 hkfqkline 前复权）",
  category: "equity",
  provider: "tencent",
  sourceUrl: `${TENCENT_HK_DAILY_URL}?param=hk00700,day,,,5,qfq`,
  params: z
    .object({
      symbol: HK_SYMBOL,
      /** Inclusive window start (`YYYY-MM-DD`); the vendor treats it as a lower bound. */
      from: z.iso.date().optional(),
      /** Inclusive window end (`YYYY-MM-DD`); the reply's last bar is at or before it. */
      to: z.iso.date().optional(),
      /** Bar count requested; the vendor caps one reply at 640 rows. */
      limit: z.coerce.number().int().min(1).max(HK_MAX_LIMIT).default(320),
    })
    .refine(
      (values) => values.from === undefined || values.to === undefined || values.from <= values.to,
      { message: "from must be earlier than or equal to to", path: ["from"] },
    ),
  sampleParams: { symbol: "00700", limit: 5 },
  response: hkDailyResponse,
  rateLimitClass: "none",
  cacheTtlSec: 60,
  authRequired: false,
  tier: "probation",
  notes:
    "腾讯港股日线 hkfqkline（param=hk00700,day,from,to,count,qfq，需 Referer gu.qq.com）：**前复权**（除权后历史会追溯重算，非 PIT）。响应 `{code,msg,data:{hk00700:{qfqday:[[date,open,close,high,low,volume,…]]}}}`，行序是**开-收-高-低**（不是 OHLC），第 7 项是分红对象、其后为分红因子与成交额，均忽略；volume 单位**股**（00700 2026-09-10 22,333,165 股，与新浪港股快照 17.9M 股同量级，不是 A 股的手）。**窗口语义实测（2026-12-05）**：`count` 是回看根数、`to` 是右端上界，`from` 只作下界——2022-01-01..2024-12-31 请求返回 640 根 2022-05-31..2024-12-31，因此长历史必须按 ≤640 根分窗。tier=probation 的原因：腾讯 fqkline 家族（同一 host web.ifzq.gtimg.cn）在 2026-12-04 对 A 股返回过 501，属反爬限流而非 outage；本接口 2026-12-05 实测可用（60 根 11,149 B / 176ms、有界窗口 640 根 83,263 B / ~250ms），但未积累多日稳定样本前不标 certified。",
  buildRequest: (values) => {
    const code = `hk${hkStockCode(String(values.symbol))}`;
    const from = values.from === undefined ? "1990-01-01" : String(values.from);
    const to = values.to === undefined ? "2099-12-31" : String(values.to);
    const limit = Number(values.limit ?? 320);
    const param = [code, "day", from, to, String(limit), "qfq"].join(",");
    const query = new URLSearchParams({ param });
    return {
      url: `${TENCENT_HK_DAILY_URL}?${query.toString()}`,
      headers: upstreamHeaders(TENCENT_REFERER),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "tencent hk daily");
    const data = expectRecord(root.data, "tencent hk daily .data");
    const codes = Object.keys(data).filter((key) => /^hk\d{5}$/i.test(key));
    const code = codes[0];
    if (code === undefined) {
      throw new Error("tencent hk daily .data has no hkNNNNN stock code key");
    }
    const block = expectRecord(data[code], `tencent hk daily .data.${code}`);
    const rawRows = block.qfqday ?? block.day;
    if (rawRows === undefined) {
      throw new Error(`tencent hk daily .data.${code} has neither qfqday nor day`);
    }
    const rows = expectArray(rawRows, `tencent hk daily .data.${code}.qfqday`);

    const byDate = new Map<string, HkDailyBar>();
    let skipped = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) {
        skipped += 1;
        continue;
      }
      const date = toTrimmedString(row[0]);
      const numbers = row.slice(1, 6).map(toFiniteNumber);
      if (
        date === undefined ||
        !z.iso.date().safeParse(date).success ||
        numbers.some((value) => value === undefined)
      ) {
        skipped += 1;
        continue;
      }
      const [open, close, high, low, volume] = numbers as [number, number, number, number, number];
      // Vendor row order is open-close-high-low; the normalised shape is OHLC.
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
        volume: Math.max(0, Math.round(volume)),
      });
    }

    if (byDate.size === 0 && rows.length > 0) {
      throw new Error(
        `tencent hk daily returned ${rows.length} rows but none were usable (${skipped} skipped)`,
      );
    }

    const symbol = hkTicker(code.slice(2));
    const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
    return {
      symbol,
      currency: "HKD" as const,
      timezone: "Asia/Hong_Kong" as const,
      bars,
      ...(skipped === 0 ? {} : { skipped }),
    };
  },
});
