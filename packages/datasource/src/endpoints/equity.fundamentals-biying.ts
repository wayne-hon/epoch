import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingCode,
} from "./equity.daily-biying";
import {
  asRecord,
  expectArray,
  RESEARCH_USER_AGENT,
  toFiniteNumber,
  toTrimmedString,
} from "./shared";

/**
 * 基本面三件套（必盈 `/hscp/*`）。
 *
 * 厂商 docx 里的 `/hscp` 分类不止三个，但 2026-12-09 实测只有以下三条可用，
 * 其余 `/hscp/fh`、`/hscp/fhrz`、`/hscp/jjgf`、`/hscp/gd`、`/hscp/gdfx`、
 * `/hsstock/financial/*` 全部返回 **502 `bypass miss; FastAPI removed`**（厂商下线），
 * 因此不接入、也不伪造空数据。
 *
 * | endpoint | 上游 | 实测 |
 * | --- | --- | --- |
 * | `cn.equity.profile_biying` | `/hscp/gsjj/{bare}/{licence}` | 1 个对象，30+ 字段中文字符串 |
 * | `cn.equity.forecast_biying` | `/hscp/yjyg/{bare}/{licence}` | 20 行业绩预告 |
 * | `cn.equity.financial_metrics_biying` | `/hscp/cwzb/{bare}/{licence}` | 4 期财务指标 |
 *
 * 归一化只做**结构与单位**：简介取可确认的字段（名称/上市日/发行价/注册资本原串/
 * 行业/董秘/联系方式/地址/简介/经营范围/概念），预告保留厂商原句（`abs` 是整句，
 * 不解析数字），财务指标保留厂商字段码（`values` 映射，"--"→null）——厂商字段语义
 * 未在 docx 中逐项定义，数据层不发明含义。
 */

export const BIYING_PROFILE_ENDPOINT_ID = "cn.equity.profile_biying";
export const BIYING_FORECAST_ENDPOINT_ID = "cn.equity.forecast_biying";
export const BIYING_FINANCIAL_METRICS_ENDPOINT_ID = "cn.equity.financial_metrics_biying";
export const BIYING_HSCP_URL = `${BIYING_BASE_URL}/hscp`;

const symbolParams = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ|BJ))?$/i, 'symbol must look like "601857" or "601857.SH"'),
});

const profileResponse = z.object({
  symbol: z.string().optional(),
  name: z.string().nullable(),
  enName: z.string().nullable(),
  market: z.string().nullable(),
  /** 上市日期（YYYY-MM-DD）。 */
  listDate: z.iso.date().nullable(),
  /** 发行价（元），字符串经数值化；"--"→null。 */
  issuePrice: z.number().positive().nullable(),
  /** 注册日期。 */
  registerDate: z.iso.date().nullable(),
  /** 注册资本（厂商原串，如 "18302100万元(CNY)"，单位不统一故不转数字）。 */
  registerCapital: z.string().nullable(),
  companyType: z.string().nullable(),
  organizerType: z.string().nullable(),
  secretary: z.string().nullable(),
  phone: z.string().nullable(),
  fax: z.string().nullable(),
  email: z.string().nullable(),
  website: z.string().nullable(),
  postcode: z.string().nullable(),
  address: z.string().nullable(),
  officeAddress: z.string().nullable(),
  /** 公司简介。 */
  description: z.string().nullable(),
  /** 经营范围。 */
  businessScope: z.string().nullable(),
  /** 所属概念（厂商原串，逗号分隔）。 */
  concepts: z.string().nullable(),
  raw: z.record(z.string(), z.string()),
});

const forecastResponse = z.object({
  symbol: z.string().optional(),
  rows: z.array(
    z.object({
      /** 公告日期。 */
      announceDate: z.iso.date().nullable(),
      /** 报告期。 */
      reportDate: z.iso.date().nullable(),
      /** 预告类型（预增/预减/…）。 */
      type: z.string().nullable(),
      /** 厂商原句（含数值区间），不解析。 */
      summary: z.string().nullable(),
    }),
  ),
});

const metricsResponse = z.object({
  symbol: z.string().optional(),
  rows: z.array(
    z.object({
      /** 报告期。 */
      reportDate: z.iso.date(),
      /** 厂商字段码 → 数值；"--"/缺失 = null。 */
      values: z.record(z.string(), z.number().nullable()),
    }),
  ),
});

function numericOrNull(value: unknown): number | null {
  const parsed = toFiniteNumber(value);
  return parsed ?? null;
}

function stringOrNull(value: unknown): string | null {
  const text = toTrimmedString(value);
  return text === undefined || text === "--" ? null : text;
}

function isoOrNull(value: unknown): string | null {
  const text = toTrimmedString(value);
  if (text === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  return text;
}

export function parseBiyingProfile(raw: unknown): Omit<z.infer<typeof profileResponse>, "symbol"> {
  const record = asRecord(raw);
  if (record === undefined) throw new Error(`${BIYING_PROFILE_ENDPOINT_ID} body is not an object`);
  const rawText: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const text = toTrimmedString(value);
    if (text !== undefined) rawText[key] = text;
  }
  return {
    name: stringOrNull(record.name),
    enName: stringOrNull(record.ename),
    market: stringOrNull(record.market),
    listDate: isoOrNull(record.ldate),
    issuePrice: numericOrNull(record.sprice),
    registerDate: isoOrNull(record.rdate),
    registerCapital: stringOrNull(record.rprice),
    companyType: stringOrNull(record.instype),
    organizerType: stringOrNull(record.organ),
    secretary: stringOrNull(record.secre),
    phone: stringOrNull(record.phone),
    fax: stringOrNull(record.fax),
    email: stringOrNull(record.email),
    website: stringOrNull(record.site),
    postcode: stringOrNull(record.post),
    address: stringOrNull(record.addr),
    officeAddress: stringOrNull(record.oaddr),
    description: stringOrNull(record.desc),
    businessScope: stringOrNull(record.bscope),
    concepts: stringOrNull(record.idea),
    raw: rawText,
  };
}

export function parseBiyingForecast(raw: unknown): {
  rows: z.infer<typeof forecastResponse>["rows"];
} {
  const items = expectArray(raw, `${BIYING_FORECAST_ENDPOINT_ID} body`);
  const rows: z.infer<typeof forecastResponse>["rows"] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    rows.push({
      announceDate: isoOrNull(record.pdate),
      reportDate: isoOrNull(record.rdate),
      type: stringOrNull(record.type),
      summary: stringOrNull(record.abs),
    });
  }
  rows.sort((left, right) => (left.announceDate ?? "").localeCompare(right.announceDate ?? ""));
  return { rows };
}

export function parseBiyingFinancialMetrics(raw: unknown): {
  rows: z.infer<typeof metricsResponse>["rows"];
} {
  const items = expectArray(raw, `${BIYING_FINANCIAL_METRICS_ENDPOINT_ID} body`);
  const rows: z.infer<typeof metricsResponse>["rows"] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const date = isoOrNull(record.date);
    if (date === null) continue;
    const values: Record<string, number | null> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === "date") continue;
      values[key] = numericOrNull(value);
    }
    rows.push({ reportDate: date, values });
  }
  rows.sort((left, right) => left.reportDate.localeCompare(right.reportDate));
  return { rows };
}

/** Build a request for `/hscp/{family}/{bare}/{licence}`. */
function hscpUrl(family: string, symbol: unknown, key: string): string {
  const code = toBiyingCode(String(symbol)).replace(/\.(SH|SZ|BJ)$/, "");
  return `${BIYING_HSCP_URL}/${family}/${code}/${key}`;
}

const YIELDED = { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT } as const;

function htmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function createBiyingFundamentalEndpoints(
  options: BiyingCredentialOptions = {},
): EndpointDefinition[] {
  const resolveKey = createBiyingKeyResolver(options);

  return [
    defineEndpoint({
      id: BIYING_PROFILE_ENDPOINT_ID,
      title: "公司简介（必盈数据 hscp/gsjj）",
      category: "equity",
      provider: "biying",
      sourceUrl: `${BIYING_HSCP_URL}/gsjj`,
      params: symbolParams,
      sampleParams: { symbol: "601857.SH" },
      response: profileResponse,
      rateLimitClass: "vendor",
      cacheTtlSec: 3600,
      authRequired: true,
      tier: "probation",
      capability: "equity.profile.cn",
      vendor: "biying",
      notes:
        "GET /hscp/gsjj/{裸码}/{licence}（实测 601857 返回 30+ 中文字段）。归一化取可确认字段（名称/上市日/发行价/注册资本原串/行业/董秘/联系方式/地址/简介/经营范围/概念），其余原样放进 raw；'--'→null，不猜测单位。",
      buildRequest: (values) => ({
        url: hscpUrl(
          "gsjj",
          values.symbol,
          requireBiyingKey(resolveKey, BIYING_PROFILE_ENDPOINT_ID),
        ),
        headers: YIELDED,
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: (body) => {
        const record = asRecord(body);
        const text = record === undefined ? undefined : toTrimmedString(record.desc);
        const parsed = parseBiyingProfile(body);
        return text === undefined ? parsed : { ...parsed, description: htmlText(text) };
      },
    }),
    defineEndpoint({
      id: BIYING_FORECAST_ENDPOINT_ID,
      title: "业绩预告（必盈数据 hscp/yjyg）",
      category: "equity",
      provider: "biying",
      sourceUrl: `${BIYING_HSCP_URL}/yjyg`,
      params: symbolParams,
      sampleParams: { symbol: "601857.SH" },
      response: forecastResponse,
      rateLimitClass: "vendor",
      cacheTtlSec: 3600,
      authRequired: true,
      tier: "probation",
      capability: "equity.forecast.cn",
      vendor: "biying",
      notes:
        "GET /hscp/yjyg/{裸码}/{licence}：实测 20 行 {pdate,rdate,type,abs}。abs 是整句（含数值区间），保留原句不解析；'old' 语义未确认，不输出。",
      buildRequest: (values) => ({
        url: hscpUrl(
          "yjyg",
          values.symbol,
          requireBiyingKey(resolveKey, BIYING_FORECAST_ENDPOINT_ID),
        ),
        headers: YIELDED,
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseBiyingForecast,
    }),
    defineEndpoint({
      id: BIYING_FINANCIAL_METRICS_ENDPOINT_ID,
      title: "财务指标（必盈数据 hscp/cwzb）",
      category: "equity",
      provider: "biying",
      sourceUrl: `${BIYING_HSCP_URL}/cwzb`,
      params: symbolParams,
      sampleParams: { symbol: "601857.SH" },
      response: metricsResponse,
      rateLimitClass: "vendor",
      cacheTtlSec: 3600,
      authRequired: true,
      tier: "probation",
      capability: "equity.financial_metrics.cn",
      vendor: "biying",
      notes:
        "GET /hscp/cwzb/{裸码}/{licence}：实测 4 期、~90 个比率字段（tbmg/jqmg/mgsy/…）。字段语义 docx 未逐项给出，归一化只把数值字符串转 number、'--'→null 并保留厂商字段码，不重命名。",
      buildRequest: (values) => ({
        url: hscpUrl(
          "cwzb",
          values.symbol,
          requireBiyingKey(resolveKey, BIYING_FINANCIAL_METRICS_ENDPOINT_ID),
        ),
        headers: YIELDED,
      }),
      read: async (fetchResponse) => await fetchResponse.json(),
      parse: parseBiyingFinancialMetrics,
    }),
  ];
}

export const biyingFundamentalEndpoints: EndpointDefinition[] = createBiyingFundamentalEndpoints();
