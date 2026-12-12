import { z } from "zod";
import { defineEndpoint } from "../definition";

/**
 * 场外基金列表（东方财富 `fundcode_search.js`）。
 *
 * 该文件是 JS 而不是 JSON：`var r = [[code, pinyin, name, type, pinyinFull], …]`，
 * 因此端点声明 `read: response.text()` 后自行截取数组。返回全部公募基金代码与
 * 名称/类型，供 `ingest:multi-asset` 建 A股基金标的（不在交易所，exchange=OF）。
 */
const response = z.object({
  total: z.number().int().nonnegative(),
  funds: z.array(
    z.object({
      code: z.string().min(5),
      name: z.string().min(1),
      type: z.string(),
    }),
  ),
});

export const fundUniverseEndpoint = defineEndpoint({
  id: "cn.fund.universe_eastmoney",
  title: "公募基金列表（东财 fundcode_search.js）",
  category: "fund",
  provider: "eastmoney",
  sourceUrl: "https://fund.eastmoney.com/js/fundcode_search.js",
  params: z.object({}),
  sampleParams: {},
  response,
  rateLimitClass: "eastmoney_push2",
  cacheTtlSec: 3_600,
  authRequired: false,
  tier: "probation",
  notes:
    "东财基金代码表：`var r = [[code, 拼音, 名称, 类型, 拼音全], …]`。一次请求返回全部公募基金（约 1.9 万条），无需分页；类型如“混合型-灵活”“指数型-股票”。2026-12-11 实测 200/可直接解析；作为 A股基金基础设施的第一步，净值/行情接入在后续批次。",
  read: async (fetchResponse) => await fetchResponse.text(),
  rows: (data) => {
    const payload = data as { funds?: unknown };
    return Array.isArray(payload.funds) ? payload.funds.length : 0;
  },
  buildRequest: () => ({
    url: "https://fund.eastmoney.com/js/fundcode_search.js",
    headers: { "User-Agent": "EpochResearchBot/1.0" },
  }),
  parse: (raw) => {
    if (typeof raw !== "string") throw new Error("fundcode_search returned a non-text body");
    const match = /var\s+r\s*=\s*(\[[\s\S]*\]);/.exec(raw);
    if (match === null) throw new Error("fundcode_search body has no `var r = [...]` array");
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1] as string);
    } catch {
      throw new Error("fundcode_search array is not valid JSON");
    }
    if (!Array.isArray(parsed)) throw new Error("fundcode_search array is malformed");
    const funds: Array<{ code: string; name: string; type: string }> = [];
    for (const item of parsed) {
      if (!Array.isArray(item)) continue;
      const code = typeof item[0] === "string" ? item[0].trim() : "";
      const name = typeof item[2] === "string" ? item[2].trim() : "";
      const type = typeof item[3] === "string" ? item[3].trim() : "";
      if (code.length < 5 || name.length === 0) continue;
      funds.push({ code, name, type });
    }
    if (funds.length === 0) throw new Error("fundcode_search contains no usable funds");
    return { total: funds.length, funds };
  },
});
