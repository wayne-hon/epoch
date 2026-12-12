import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { defaultVendorEnv, TUSHARE_TOKEN_ENV, type VendorEnv } from "../vendors";
import {
  exchangeOf,
  expectArray,
  expectRecord,
  toExchangeSymbol,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * Paid-source placeholder: daily OHLCV bars from Tushare Pro `daily`.
 *
 * This endpoint exists to prove that a paid vendor can be *dropped into* the
 * capability chain without touching business callers: `equity.daily.cn` already
 * has free sources (`cn.equity.daily_tx` → `cn.equity.kline_sina`), and setting
 * `TUSHARE_TOKEN` makes this endpoint the chain's primary source
 * (`resolveCapabilityChain` prefers configured paid vendors).
 *
 * Contract notes (deliberate, read before replacing the free sources):
 * - request: `POST https://api.tushare.pro` with
 *   `{ api_name: "daily", token, params: { ts_code, start_date?, end_date? }, fields }`;
 * - response envelope `{ code, msg, data: { fields, items } }`; rows are keyed by
 *   `fields`, never by position, so a vendor adding a column cannot shift them;
 * - `trade_date` (`YYYYMMDD`) becomes an ISO **date** `YYYY-MM-DD`, not an
 *   instant — the exchange date is the only time information the free feed and
 *   Tushare agree on;
 * - `vol` is in 手 (lots): `volume` is converted to shares (×100), like the
 *   Tencent source; prices are **unadjusted** (no `adjust` parameter: Tushare
 *   `daily` has none), so a qfq request is served raw — check `usedId`/`vendor`;
 * - the adapter never touches the network without a token: `buildRequest`
 *   throws before any request when `TUSHARE_TOKEN` is absent, and the endpoint
 *   is registered `blocked`, which also keeps it out of capability chains.
 *
 * Tests never call the real API: `createTushareDailyEndpoint({ token })` plus an
 * injected `fetchImpl` fixture is the whole verification path.
 */

/** Tushare Pro endpoint URL (single POST endpoint for every `api_name`). */
export const TUSHARE_DAILY_URL = "https://api.tushare.pro";

/** Columns requested from the `daily` endpoint, in Tushare's own order. */
export const TUSHARE_DAILY_FIELDS = "ts_code,trade_date,open,high,low,close,vol";

const params = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ|BJ))?$/, 'symbol must look like "600519" or "600519.SH"'),
  /** Inclusive window start (`YYYY-MM-DD`) → `start_date`. */
  from: z.iso.date().optional(),
  /** Inclusive window end (`YYYY-MM-DD`) → `end_date`. */
  to: z.iso.date().optional(),
  /** Tail cap; kept at the free daily sources' 500 so the chain stays parameter-compatible. */
  limit: z.coerce.number().int().min(1).max(500).default(120),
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
  /** Recovered from `ts_code` when rows exist; omitted for an empty window. */
  symbol: z.string().min(1).optional(),
  bars: z.array(bar),
});

export interface CreateTushareDailyEndpointOptions {
  /** Explicit token (tests); defaults to `TUSHARE_TOKEN` from `env`. */
  token?: string;
  /** Env source when `token` is not given; defaults to `process.env`. */
  env?: VendorEnv;
}

/** Normalise a platform symbol to a Tushare `ts_code` (`600519` → `600519.SH`). */
export function toTushareCode(symbol: string): string {
  const value = symbol.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(value)) return value;
  if (!/^\d{6}$/.test(value)) {
    throw new Error(
      `Cannot map "${symbol}" to a Tushare ts_code; expected "600519.SH" or "600519".`,
    );
  }
  const exchange = exchangeOf(value);
  if (exchange === undefined) {
    throw new Error(`Cannot infer the exchange for A-share code "${value}".`);
  }
  return `${value}.${exchange}`;
}

/**
 * Build the Tushare daily endpoint.
 *
 * The token is captured at construction time (boot/import time for the built-in
 * catalog) so `tier` can express readiness: a paid source that is not configured
 * is `blocked` and never enters a capability chain. The environment is never
 * read again at request time, which keeps `buildRequest` deterministic.
 */
export function createTushareDailyEndpoint(
  options: CreateTushareDailyEndpointOptions = {},
): EndpointDefinition {
  const env = options.env ?? defaultVendorEnv();
  const rawToken = options.token ?? env[TUSHARE_TOKEN_ENV];
  const token =
    typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : undefined;

  return defineEndpoint({
    id: "cn.equity.daily_tushare",
    title: "个股日线（Tushare Pro daily，不复权，付费源）",
    category: "equity",
    provider: "tushare",
    sourceUrl: TUSHARE_DAILY_URL,
    params,
    sampleParams: { symbol: "600519.SH", from: "2024-12-20", to: "2024-12-27", limit: 5 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 300,
    authRequired: true,
    // No token → blocked (the chain skips it); configured → probation until a
    // live probe promotes it. Never claim certified without a measured probe.
    tier: token === undefined ? "blocked" : "probation",
    fallbacks: ["cn.equity.daily_tx"],
    capability: "equity.daily.cn",
    vendor: "tushare",
    notes:
      "付费占位源（Tushare Pro daily）。需 TUSHARE_TOKEN，未配置时 register 为 blocked 且不进入 capability 链（equity.daily.cn 仍是腾讯/新浪）。不复权（daily 无复权字段，复权需 adj_factor/pro_bar）；vol 单位手，归一化时 ×100→股；trade_date YYYYMMDD→交易日 ISO 日期（UTC 00:00，与东财/腾讯口径一致）；无 PIT 保证（历史行可能被事后修订）；limit 上限 500 与免费日线一致以保持链条参数兼容；测试只注入 fixture fetch，不联网。",
    buildRequest: (values) => {
      if (token === undefined) {
        throw new Error(
          `Endpoint "cn.equity.daily_tushare" needs a Tushare Pro token: set ${TUSHARE_TOKEN_ENV}.`,
        );
      }
      const requestParams: { ts_code: string; start_date?: string; end_date?: string } = {
        ts_code: toTushareCode(String(values.symbol)),
      };
      if (values.from !== undefined) requestParams.start_date = toTushareDate(String(values.from));
      if (values.to !== undefined) requestParams.end_date = toTushareDate(String(values.to));
      return {
        url: TUSHARE_DAILY_URL,
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          api_name: "daily",
          token,
          params: requestParams,
          fields: TUSHARE_DAILY_FIELDS,
        }),
      };
    },
    parse: (raw) => parseTushareDaily(raw),
  });
}

/**
 * Parse a Tushare envelope into the normalised `{ symbol?, bars }` shape.
 *
 * Mirrors `packages/core`'s `parseTushareDailyResponse` column handling (fields
 * come from `data.fields`, not position), but normalises rows into the interface
 * layer's `bars` contract instead of `Candle`.
 */
export function parseTushareDaily(raw: unknown): {
  symbol?: string;
  bars: Array<z.infer<typeof bar>>;
} {
  const payload = expectRecord(raw, "tushare response");
  const code = Number(payload.code ?? 0);
  if (!Number.isFinite(code) || code !== 0) {
    const message = toTrimmedString(payload.msg) ?? "unknown error";
    throw new Error(`Tushare API error ${code}: ${message}`);
  }
  const data = expectRecord(payload.data, "tushare response .data");
  const fields = expectArray(data.fields, "tushare response .data.fields").map((field, index) => {
    if (typeof field !== "string") {
      throw new Error(`tushare response .data.fields[${index}] is not a string`);
    }
    return field;
  });
  const items = expectArray(data.items, "tushare response .data.items");

  const byDate = new Map<string, z.infer<typeof bar>>();
  let symbol: string | undefined;

  for (const item of items) {
    if (!Array.isArray(item)) continue;
    const row = new Map<string, unknown>();
    for (let index = 0; index < fields.length; index += 1) {
      row.set(fields[index] as string, item[index]);
    }

    const tradeDate = toIsoDate(row.get("trade_date"));
    if (tradeDate === null) continue;
    const numbers = ["open", "high", "low", "close"].map((field) => toFiniteNumber(row.get(field)));
    if (numbers.some((value) => value === undefined)) continue;
    const [open, high, low, close] = numbers as [number, number, number, number];
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || high < low) continue;

    const volume = toFiniteNumber(row.get("vol"));
    byDate.set(tradeDate, {
      date: tradeDate,
      open,
      high,
      low,
      close,
      // 手 → 股; missing/zero volume is a valid suspended session.
      volume: volume === undefined || volume <= 0 ? 0 : Math.round(volume * 100),
    });

    const tsCode = toTrimmedString(row.get("ts_code"));
    if (tsCode !== undefined && symbol === undefined) {
      symbol = normalizeTsCode(tsCode);
    }
  }

  const bars = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
  return symbol === undefined ? { bars } : { symbol, bars };
}

/** `YYYYMMDD` → `YYYY-MM-DD`; `null` for anything that is not a real date. */
function toIsoDate(value: unknown): string | null {
  const text = toTrimmedString(value);
  if (text === undefined || !/^\d{8}$/.test(text)) return null;
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(4, 6));
  const day = Number(text.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
}

/** `600519.SH` → platform symbol (already the same shape); unknown stays verbatim. */
function normalizeTsCode(tsCode: string): string {
  return /^\d{6}\.(SH|SZ|BJ)$/i.test(tsCode) ? tsCode.toUpperCase() : toExchangeSymbol(tsCode);
}

function toTushareDate(isoDate: string): string {
  return isoDate.replaceAll("-", "");
}

/**
 * Built-in instance, configured from the process environment at import time.
 *
 * Without `TUSHARE_TOKEN` it is registered `blocked`, so the API can list it as
 * "a paid source you can enable" without ever calling the upstream.
 */
export const tushareDailyEndpoint: EndpointDefinition = createTushareDailyEndpoint();
