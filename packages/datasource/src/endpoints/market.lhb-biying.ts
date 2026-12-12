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
  expectRecord,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * 龙虎榜每日详情（必盈 `/hilh/mrxq/{licence}`）。
 *
 * 实测（2026-12-08）：HTTP 200 / 5.7 KB，对象形状 `{ t: "YYYY-MM-DD", <类别>: [...] }`，
 * 12 个类别：`dpl7` 跌幅偏离 7%、`zpl7` 涨幅偏离 7%、`z20` 三日涨幅偏离累计 20%、
 * `df15` 三日跌幅偏离累计 20%、`h20` 换手率 20%、`zf15` 振幅 15%、
 * `st15/std15/st12/std12` ST 类偏离、`wxz` 无涨跌幅限制、`wxztp` 无涨跌幅限制异常波动停牌。
 *
 * 行字段 `{ dm, mc, c, val, v, e }`：`c` 收盘价（元）、`val` 涨跌幅（百分数）、
 * `v` 成交量（万股）、`e` 成交额（万元）。单位交叉验证：`e / (v × 10^4) ≈ c`
 * （2026-12-04 实测 `000158`：1,853,361.97 万元 ÷ 80,423.04 万股 ≈ 23.04 元，收盘
 * 24.19 元，落在当日 VWAP 量级）。归一化把 `v` 换成股、`e` 换成元、`val` 换成比率。
 *
 * 每日 20:00 更新，故缓存 10 分钟；类别名保留厂商键（不做中文翻译），
 * 由消费方查表，避免在数据层硬编码展示文案。
 */

export const BIYING_LHB_ENDPOINT_ID = "cn.market.lhb_biying";
export const BIYING_LHB_PATH = "/hilh/mrxq";
export const BIYING_LHB_URL = `${BIYING_BASE_URL}${BIYING_LHB_PATH}`;

/** Documented category keys; unknown keys are still passed through with rows. */
export const LHB_CATEGORY_KEYS = [
  "dpl7",
  "zpl7",
  "z20",
  "df15",
  "h20",
  "zf15",
  "st15",
  "std15",
  "st12",
  "std12",
  "wxz",
  "wxztp",
] as const;

const row = z.object({
  symbol: z.string(),
  name: z.string(),
  close: z.number().positive(),
  /** Ratio, e.g. 0.0999 = +9.99%. */
  changePercent: z.number(),
  volume: z.number().nonnegative(),
  amount: z.number().nonnegative(),
});

const response = z.object({
  asOf: z.iso.date(),
  categories: z.array(z.object({ key: z.string(), rows: z.array(row) })),
});

export function parseBiyingLhb(raw: unknown): z.infer<typeof response> {
  const body = expectRecord(raw, `${BIYING_LHB_ENDPOINT_ID} body`);
  const asOf = toTrimmedString(body.t);
  if (asOf === undefined) {
    throw new Error(`${BIYING_LHB_ENDPOINT_ID} body has no trading date (t)`);
  }
  const categories: Array<{ key: string; rows: z.infer<typeof row>[] }> = [];
  for (const [key, value] of Object.entries(body)) {
    if (key === "t" || !Array.isArray(value)) continue;
    const rows: z.infer<typeof row>[] = [];
    for (const item of value) {
      const record = asRecord(item);
      if (record === undefined) continue;
      const symbol = toTrimmedString(record.dm);
      const name = toTrimmedString(record.mc);
      const close = toFiniteNumber(record.c);
      const pct = toFiniteNumber(record.val);
      const volumeWan = toFiniteNumber(record.v);
      const amountWan = toFiniteNumber(record.e);
      if (
        symbol === undefined ||
        name === undefined ||
        close === undefined ||
        pct === undefined ||
        volumeWan === undefined ||
        amountWan === undefined
      ) {
        continue;
      }
      if (!(close > 0) || volumeWan < 0 || amountWan < 0) continue;
      rows.push({
        symbol,
        name,
        close,
        changePercent: pct / 100,
        volume: Math.round(volumeWan * 10_000),
        amount: Math.round(amountWan * 10_000),
      });
    }
    categories.push({ key, rows });
  }
  return { asOf, categories };
}

export function createBiyingLhbEndpoint(options: BiyingCredentialOptions = {}): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_LHB_ENDPOINT_ID,
    title: "龙虎榜每日详情（必盈数据 hilh/mrxq）",
    category: "market",
    provider: "biying",
    sourceUrl: BIYING_LHB_URL,
    params: z.object({}),
    sampleParams: {},
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 600,
    authRequired: true,
    tier: "probation",
    capability: "market.lhb.cn",
    vendor: "biying",
    notes:
      "GET /hilh/mrxq/{licence}：每日 20:00 更新，返回对象 {t, 12 个类别数组}；类别键保留厂商原样（dpl7/zpl7/z20/df15/h20/zf15/st15/std15/st12/std12/wxz/wxztp）。" +
      "行 {dm,mc,c,val,v,e}：v 万股→股、e 万元→元、val 百分数→比率（val / 100），单位经 e/(v×10^4)≈c 交叉验证。" +
      "归一化不做中文翻译（展示层查表），未知类别同样透传，不丢数据。",
    buildRequest: () => {
      const key = requireBiyingKey(resolveKey, BIYING_LHB_ENDPOINT_ID);
      return {
        url: `${BIYING_LHB_URL}/${key}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse) => await fetchResponse.json(),
    parse: parseBiyingLhb,
  });
}

export const biyingLhbEndpoint: EndpointDefinition = createBiyingLhbEndpoint();
