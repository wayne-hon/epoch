import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import {
  asRecord,
  expectArray,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * 北交所（必盈 `/bj/*` 路径族）。
 *
 * 北交所在必盈上走**独立路径**（沪深是 `/hsstock/…`、`/hsrl/…`）：
 *
 * | endpoint | 上游 | 实测（2026-12-09） |
 * | --- | --- | --- |
 * | `cn.bse.universe_biying` | `/bj/list/all/{licence}` | 358 行 `{dm:"920000.BJ", mc, jys:"BJ"}` |
 * | `cn.bse.quote_biying` | `/bj/stock/real/time/{code}/{licence}` | 单对象，字段与沪深实时快照同构 |
 * | `cn.bse.depth_biying` | `/bj/stock/real/five/{code}/{licence}` | `{ps:[],pb:[],vs:[],vb:[],t}` |
 *
 * 实时快照口径与 `cn.equity.quote_biying` 一致：`p` 最新价、`yc` 昨收、`ud` 涨跌额、
 * `pc` 涨跌幅（百分数→比率）、`zf` 振幅、`tr` 换手率、`cje` 成交额、`pv` 精确股数
 * （`v` 是手，只在 `pv` 缺失时 ×100 兜底）、`t` 为交易所本地时间。
 *
 * 五档：`ps` 卖价升序、`pb` 买价降序、`vs`/`vb` 对应挂单量（手，×100→股），
 * 与沪深 `cn.equity.depth_biying` 同一套归一化。
 */

export const BIYING_BSE_UNIVERSE_ENDPOINT_ID = "cn.bse.universe_biying";
export const BIYING_BSE_QUOTE_ENDPOINT_ID = "cn.bse.quote_biying";
export const BIYING_BSE_DEPTH_ENDPOINT_ID = "cn.bse.depth_biying";
export const BIYING_BSE_URL = `${BIYING_BASE_URL}/bj`;

const quoteResponse = z.object({
  symbol: z.string().optional(),
  price: z.number().positive(),
  previousClose: z.number().positive(),
  open: z.number().positive().optional(),
  high: z.number().positive().optional(),
  low: z.number().positive().optional(),
  change: z.number(),
  changePercent: z.number(),
  amplitude: z.number().nonnegative().optional(),
  turnoverRate: z.number().nonnegative().optional(),
  pe: z.number().optional(),
  pb: z.number().optional(),
  amount: z.number().nonnegative().optional(),
  /** 股。 */
  volume: z.number().nonnegative().optional(),
  time: z.string().optional(),
});

const depthLevel = z.object({
  price: z.number().positive(),
  /** 股。 */
  volume: z.number().nonnegative(),
});

const depthResponse = z.object({
  symbol: z.string().optional(),
  asks: z.array(depthLevel).max(5),
  bids: z.array(depthLevel).max(5),
  time: z.string().optional(),
});

const BSE_VOLUME_MULTIPLIER = 100;

export function parseBseUniverse(raw: unknown): {
  rows: Array<{ symbol: string; name: string; exchange: "BJ" }>;
} {
  const items = expectArray(raw, `${BIYING_BSE_UNIVERSE_ENDPOINT_ID} body`);
  const rows: Array<{ symbol: string; name: string; exchange: "BJ" }> = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const symbol = toTrimmedString(record.dm);
    const name = toTrimmedString(record.mc);
    if (symbol === undefined || name === undefined || !symbol.endsWith(".BJ")) continue;
    rows.push({ symbol, name, exchange: "BJ" });
  }
  rows.sort((left, right) => left.symbol.localeCompare(right.symbol));
  return { rows };
}

export function parseBiyingRealtimeSnapshot(
  raw: unknown,
  endpointId: string = BIYING_BSE_QUOTE_ENDPOINT_ID,
): z.infer<typeof quoteResponse> {
  const record = asRecord(raw);
  if (record === undefined) throw new Error(`${endpointId} body is not an object`);
  const price = toFiniteNumber(record.p);
  const previousClose = toFiniteNumber(record.yc);
  if (price === undefined || previousClose === undefined || previousClose <= 0 || price <= 0) {
    throw new Error(`${endpointId} snapshot has no usable price/prevClose`);
  }
  const pct = toFiniteNumber(record.pc);
  const volumeShares = toFiniteNumber(record.pv);
  const lots = toFiniteNumber(record.v);
  const volume =
    volumeShares !== undefined
      ? volumeShares
      : lots === undefined
        ? undefined
        : Math.round(lots * BSE_VOLUME_MULTIPLIER);
  const numberOrUndefined = (value: unknown) => toFiniteNumber(value);
  const time = toTrimmedString(record.t);
  return {
    price,
    previousClose,
    change: toFiniteNumber(record.ud) ?? price - previousClose,
    changePercent: pct === undefined ? (price - previousClose) / previousClose : pct / 100,
    ...(numberOrUndefined(record.o) === undefined ? {} : { open: numberOrUndefined(record.o) }),
    ...(numberOrUndefined(record.h) === undefined ? {} : { high: numberOrUndefined(record.h) }),
    ...(numberOrUndefined(record.l) === undefined ? {} : { low: numberOrUndefined(record.l) }),
    ...(numberOrUndefined(record.zf) === undefined
      ? {}
      : { amplitude: (numberOrUndefined(record.zf) as number) / 100 }),
    ...(numberOrUndefined(record.tr) === undefined
      ? {}
      : { turnoverRate: (numberOrUndefined(record.tr) as number) / 100 }),
    ...(numberOrUndefined(record.pe) === undefined ? {} : { pe: numberOrUndefined(record.pe) }),
    ...(numberOrUndefined(record.pb_ratio) === undefined
      ? {}
      : { pb: numberOrUndefined(record.pb_ratio) }),
    ...(numberOrUndefined(record.cje) === undefined
      ? {}
      : { amount: numberOrUndefined(record.cje) }),
    ...(volume === undefined ? {} : { volume }),
    ...(time === undefined ? {} : { time: toShanghaiIso(time) }),
  };
}

/** BSE quote keeps its historical name; the SH/SZ realtime snapshot shares the parser. */
export function parseBseQuote(raw: unknown): z.infer<typeof quoteResponse> {
  return parseBiyingRealtimeSnapshot(raw, BIYING_BSE_QUOTE_ENDPOINT_ID);
}

function toShanghaiIso(value: string): string {
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) {
    return `${value.replace(" ", "T")}+08:00`;
  }
  return value;
}

export function parseBseDepth(raw: unknown): z.infer<typeof depthResponse> {
  const record = asRecord(raw);
  if (record === undefined)
    throw new Error(`${BIYING_BSE_DEPTH_ENDPOINT_ID} body is not an object`);
  const pricesSell = Array.isArray(record.ps) ? record.ps : [];
  const pricesBuy = Array.isArray(record.pb) ? record.pb : [];
  const volumesSell = Array.isArray(record.vs) ? record.vs : [];
  const volumesBuy = Array.isArray(record.vb) ? record.vb : [];
  const build = (
    prices: unknown[],
    volumes: unknown[],
  ): Array<{ price: number; volume: number }> => {
    const levels: Array<{ price: number; volume: number }> = [];
    for (let index = 0; index < Math.min(prices.length, volumes.length, 5); index += 1) {
      const price = toFiniteNumber(prices[index]);
      const lots = toFiniteNumber(volumes[index]);
      if (price === undefined || lots === undefined || price <= 0 || lots < 0) continue;
      levels.push({ price, volume: Math.round(lots * BSE_VOLUME_MULTIPLIER) });
    }
    return levels;
  };
  const time = toTrimmedString(record.t);
  return {
    asks: build(pricesSell, volumesSell),
    bids: build(pricesBuy, volumesBuy),
    ...(time === undefined ? {} : { time: toShanghaiIso(time) }),
  };
}

export function createBiyingBseEndpoints(
  options: BiyingCredentialOptions = {},
): EndpointDefinition[] {
  const resolveKey = createBiyingKeyResolver(options);

  return [
    defineEndpoint({
      id: BIYING_BSE_UNIVERSE_ENDPOINT_ID,
      title: "北交所股票列表（必盈数据 bj/list/all）",
      category: "equity",
      provider: "biying",
      sourceUrl: `${BIYING_BSE_URL}/list/all`,
      params: z.object({}),
      sampleParams: {},
      response: z.object({
        rows: z.array(
          z.object({ symbol: z.string(), name: z.string(), exchange: z.literal("BJ") }),
        ),
      }),
      rateLimitClass: "vendor",
      cacheTtlSec: 3600,
      authRequired: true,
      tier: "probation",
      capability: "equity.universe.bse.cn",
      vendor: "biying",
      notes:
        "GET /bj/list/all/{licence}：实测 358 行 {dm:'920000.BJ', mc, jys:'BJ'}；归一化为 {symbol,name,exchange:'BJ'} 升序，非 .BJ 行丢弃。",
      buildRequest: () => ({
        url: `${BIYING_BSE_URL}/list/all/${requireBiyingKey(resolveKey, BIYING_BSE_UNIVERSE_ENDPOINT_ID)}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseBseUniverse,
    }),
    defineEndpoint({
      id: BIYING_BSE_QUOTE_ENDPOINT_ID,
      title: "北交所实时快照（必盈数据 bj/stock/real/time）",
      category: "equity",
      provider: "biying",
      sourceUrl: `${BIYING_BSE_URL}/stock/real/time`,
      params: z.object({
        symbol: z
          .string()
          .regex(/^\d{6}(?:\.BJ)?$/i, 'symbol must look like "920000" or "920000.BJ"'),
      }),
      sampleParams: { symbol: "920000.BJ" },
      response: quoteResponse,
      rateLimitClass: "vendor",
      cacheTtlSec: 2,
      authRequired: true,
      tier: "probation",
      capability: "quote.snapshot.bse.cn",
      vendor: "biying",
      notes:
        "GET /bj/stock/real/time/{裸码}/{licence}（实测 920000 可用）。字段与沪深实时快照同构：p/yc/ud/pc/zf/tr/cje/pv/t；pc/zf/tr 百分数→比率，pv 是精确股数（v 手×100 兜底），t 归一化为 +08:00 ISO。",
      buildRequest: (values) => {
        const key = requireBiyingKey(resolveKey, BIYING_BSE_QUOTE_ENDPOINT_ID);
        const code = String(values.symbol).replace(/\.BJ$/i, "");
        return {
          url: `${BIYING_BSE_URL}/stock/real/time/${code}/${key}`,
          headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
        };
      },
      read: async (fetchResponse) => ({
        body: await fetchResponse.json(),
        symbol: symbolFromBseUrl(fetchResponse),
      }),
      parse: (body) => {
        const record =
          body !== null && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : undefined;
        const raw = record !== undefined && record.body !== undefined ? record.body : body;
        const symbol = record === undefined ? undefined : toTrimmedString(record.symbol);
        const parsed = parseBseQuote(raw);
        return symbol === undefined ? parsed : { ...parsed, symbol };
      },
    }),
    defineEndpoint({
      id: BIYING_BSE_DEPTH_ENDPOINT_ID,
      title: "北交所五档盘口（必盈数据 bj/stock/real/five）",
      category: "equity",
      provider: "biying",
      sourceUrl: `${BIYING_BSE_URL}/stock/real/five`,
      params: z.object({
        symbol: z
          .string()
          .regex(/^\d{6}(?:\.BJ)?$/i, 'symbol must look like "920000" or "920000.BJ"'),
      }),
      sampleParams: { symbol: "920000.BJ" },
      response: depthResponse,
      rateLimitClass: "vendor",
      cacheTtlSec: 3,
      authRequired: true,
      tier: "probation",
      capability: "quote.depth.bse.cn",
      vendor: "biying",
      notes:
        "GET /bj/stock/real/five/{裸码}/{licence}。响应 {ps 卖价升序, pb 买价降序, vs/vb 挂单量, t}；挂单量按手→股 ×100（与沪深五档同一约定），坏档丢弃，空侧保留空数组。",
      buildRequest: (values) => {
        const key = requireBiyingKey(resolveKey, BIYING_BSE_DEPTH_ENDPOINT_ID);
        const code = String(values.symbol).replace(/\.BJ$/i, "");
        return {
          url: `${BIYING_BSE_URL}/stock/real/five/${code}/${key}`,
          headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
        };
      },
      read: async (fetchResponse) => ({
        body: await fetchResponse.json(),
        symbol: symbolFromBseUrl(fetchResponse),
      }),
      parse: (body) => {
        const record =
          body !== null && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : undefined;
        const raw = record !== undefined && record.body !== undefined ? record.body : body;
        const symbol = record === undefined ? undefined : toTrimmedString(record.symbol);
        const parsed = parseBseDepth(raw);
        return symbol === undefined ? parsed : { ...parsed, symbol };
      },
    }),
  ];
}

function symbolFromBseUrl(fetchResponse: unknown): string | undefined {
  const url = (fetchResponse as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    for (const segment of new URL(url).pathname.split("/")) {
      if (/^\d{6}$/.test(segment)) return `${segment}.BJ`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export const biyingBseEndpoints: EndpointDefinition[] = createBiyingBseEndpoints();
