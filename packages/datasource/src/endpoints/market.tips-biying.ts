import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
} from "./equity.daily-biying";
import { asRecord, RESEARCH_USER_AGENT, toTrimmedString } from "./shared";

/**
 * 今日交易提示（必盈 `/hitc/jrts/{licence}`，每日 15:40 更新）。
 *
 * 实测（2026-12-09）：HTTP 200 / 50.8 KB，对象 `{ t, <类别>: string[] }`，17 个类别。
 * 每个条目是**厂商拼好的一句中文**，形如
 * `"(688825) 长鑫科技：召开2026年度第3次临时股东大会"`，
 * 只有「停牌/股东大会/股权登记/基金分红/基金除息/基金登记/沪深公告/基金发行/基金结束/
 * 股票挂牌/复牌交易/其他提示/撤销风险警示/股东减持」这些固定的上部类别。
 *
 * 因此归一化只做**结构**，不做文本解析：保留类别键与原始字符串。
 * 解析「(代码) 名称：事项」的规则厂商没有承诺，猜测会把展示层锁死在一种句式的假设上。
 */

export const BIYING_TIPS_ENDPOINT_ID = "cn.market.tips_biying";
export const BIYING_TIPS_URL = `${BIYING_BASE_URL}/hitc/jrts`;

/** Documented categories (trimmed live response order); unknown keys still pass through. */
export const TIPS_CATEGORY_KEYS = [
  "tp",
  "zfssr",
  "gddh",
  "zqdjr",
  "jjfp",
  "jjcx",
  "jjdj",
  "szgg",
  "shgg",
  "jjfx",
  "jjjz",
  "gpgk",
  "fhjy",
  "obsh",
  "cqcx",
  "djr",
] as const;

const response = z.object({
  asOf: z.iso.date(),
  categories: z.array(z.object({ key: z.string(), items: z.array(z.string()) })),
});

export function parseBiyingTips(raw: unknown): z.infer<typeof response> {
  const body = asRecord(raw);
  if (body === undefined) throw new Error(`${BIYING_TIPS_ENDPOINT_ID} body is not an object`);
  const asOf = toTrimmedString(body.t);
  if (asOf === undefined)
    throw new Error(`${BIYING_TIPS_ENDPOINT_ID} body has no trading date (t)`);
  const categories: Array<{ key: string; items: string[] }> = [];
  for (const [key, value] of Object.entries(body)) {
    if (key === "t" || !Array.isArray(value)) continue;
    categories.push({
      key,
      items: value
        .map((item) => toTrimmedString(item))
        .filter((item): item is string => item !== undefined && item.length > 0),
    });
  }
  return { asOf, categories };
}

export function createBiyingTipsEndpoint(
  options: BiyingCredentialOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_TIPS_ENDPOINT_ID,
    title: "今日交易提示（必盈数据 hitc/jrts）",
    category: "market",
    provider: "biying",
    sourceUrl: BIYING_TIPS_URL,
    params: z.object({}),
    sampleParams: {},
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 1800,
    authRequired: true,
    tier: "probation",
    capability: "market.tips.cn",
    vendor: "biying",
    notes:
      "GET /hitc/jrts/{licence}，每日 15:40 更新。对象 {t, 17 个类别字符串数组}：tp 停牌、zfssr 非上市首日、gddh 股东大会、zqdjr 股权登记日、jjfp/jjcx/jjdj 基金分红/除息/登记、szgg/shgg 沪深公告、jjfx/jjjz 基金发行/结束、gpgk 挂牌、fhjy 复牌、obsh 其他、cqcx 撤销风险警示、djr 减持。" +
      "条目是厂商拼好的中文句子，本端点**只做结构归一化**、不解析文本（句式规则厂商未承诺，解析会把 UI 锁死在假设上）；未知类别透传。",
    buildRequest: () => {
      const key = requireBiyingKey(resolveKey, BIYING_TIPS_ENDPOINT_ID);
      return {
        url: `${BIYING_TIPS_URL}/${key}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse) => await fetchResponse.json(),
    parse: parseBiyingTips,
  });
}

export const biyingTipsEndpoint: EndpointDefinition = createBiyingTipsEndpoint();
