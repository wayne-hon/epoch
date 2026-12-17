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
 * 技术指标（必盈 `/hsstock/history/{indicator}/{code}.{market}/{level}/{fq}/{licence}`）。
 *
 * 实测（2026-12-09，601857）：四个指标各返回 4,633 行（日线），周线 978 行；
 * 路径形状是「指标名在 code 之前」，与日线的 `/{code}/{level}/{fq}` 顺序不同——
 * 这是探测确认的结果（错误路径会返回 400 `您选择的周期不支持`）。
 *
 * | 指标 | 字段 | 说明 |
 * | --- | --- | --- |
 * | `macd` | `dea,diff,ema12,ema26,macd,t` | 快照值，非增量 |
 * | `kdj` | `d,j,k,t` | 早期行 null（预热期），原样保留 |
 * | `ma` | `ma3,ma5,…,ma250,t` | 早期行 null |
 * | `boll` | `u,m,d,t` | 上轨/中轨/下轨，早期行 null |
 *
 * 归一化不重命名厂商指标字段（`values` 保留厂商键），只把 `t` 拆成 `date` 并把
 * 数字字符串转成 number、`--`/null 保留 null——指标口径由消费方按厂商文档解释，
 * 数据层不发明含义。
 */

export const BIYING_INDICATOR_IDS = {
  macd: "cn.equity.macd_biying",
  kdj: "cn.equity.kdj_biying",
  ma: "cn.equity.ma_biying",
  boll: "cn.equity.boll_biying",
} as const;

export type BiyingIndicator = keyof typeof BIYING_INDICATOR_IDS;

const CAPABILITY: Record<BiyingIndicator, string> = {
  macd: "equity.indicator.macd.cn",
  kdj: "equity.indicator.kdj.cn",
  ma: "equity.indicator.ma.cn",
  boll: "equity.indicator.boll.cn",
};

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ))?$/i,
      'symbol must look like "601857" or "601857.SH" (BSE has no indicator path)',
    ),
  level: z.enum(["d", "w", "m", "y"]).default("d"),
  adjust: z.enum(["forward", "qfq", "backward", "hfq", "none"]).default("forward"),
  limit: z.coerce.number().int().min(1).max(500).default(120),
});

const row = z.object({
  date: z.iso.date(),
  /** Vendor indicator fields, numeric strings converted; warm-up nulls preserved. */
  values: z.record(z.string(), z.number().nullable()),
});

const response = z.object({
  symbol: z.string().optional(),
  indicator: z.enum(["macd", "kdj", "ma", "boll"]),
  level: z.enum(["d", "w", "m", "y"]),
  rows: z.array(row),
});

const INDICATOR_ORDER: Record<BiyingIndicator, readonly string[]> = {
  macd: ["ema12", "ema26", "diff", "dea", "macd"],
  kdj: ["k", "d", "j"],
  ma: ["ma3", "ma5", "ma10", "ma15", "ma20", "ma30", "ma60", "ma120", "ma200", "ma250"],
  boll: ["u", "m", "d"],
};

export function parseBiyingIndicator(
  raw: unknown,
  indicator: BiyingIndicator,
): { rows: z.infer<typeof row>[] } {
  const items = expectArray(raw, `${BIYING_INDICATOR_IDS[indicator]} body`);
  const rows: z.infer<typeof row>[] = [];
  const dates = new Set<string>();
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const time = toTrimmedString(record.t);
    if (time === undefined) continue;
    const date = time.slice(0, 10);
    if (
      !z.iso.date().safeParse(date).success ||
      dates.has(date) ||
      !INDICATOR_ORDER[indicator].some((key) => Object.hasOwn(record, key))
    )
      throw new Error("Invalid indicator date or columns");
    dates.add(date);
    const values: Record<string, number | null> = {};
    for (const key of INDICATOR_ORDER[indicator]) {
      const rawValue = record[key];
      values[key] = toFiniteNumber(rawValue) ?? null;
    }
    rows.push({ date, values });
  }
  if (items.length && !rows.length) throw new Error("No usable indicators");
  rows.sort((left, right) => left.date.localeCompare(right.date));
  return { rows };
}

const ADJUST: Record<string, "f" | "b" | "n"> = {
  forward: "f",
  qfq: "f",
  backward: "b",
  hfq: "b",
  none: "n",
};

export function createBiyingIndicatorEndpoint(
  indicator: BiyingIndicator,
  options: BiyingCredentialOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_INDICATOR_IDS[indicator],
    title: `技术指标 ${indicator.toUpperCase()}（必盈数据 history/${indicator}）`,
    category: "equity",
    provider: "biying",
    sourceUrl: `${BIYING_BASE_URL}/hsstock/history/${indicator}`,
    params,
    sampleParams: { symbol: "601857.SH", level: "d", limit: 10 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 300,
    authRequired: true,
    tier: "probation",
    capability: CAPABILITY[indicator],
    vendor: "biying",
    notes:
      `GET /hsstock/history/${indicator}/{code}.{market}/{level}/{fq}/{licence}（指标名在 code 之前；实测 601857 日线 4,633 行、周线 978 行）。` +
      `字段 ${INDICATOR_ORDER[indicator].join("/")}，早期行 null 保留（预热期），不重命名厂商字段，只把数字字符串转 number、--→null；` +
      "level=d/w/m/y，fq=f/b/n，limit 取尾部 N 行（默认 120）。北交所无指标路径（参数校验拒绝 .BJ）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_INDICATOR_IDS[indicator]);
      const code = toBiyingCode(String(values.symbol));
      if (code.endsWith(".BJ")) {
        throw new Error(`${BIYING_INDICATOR_IDS[indicator]} has no BSE path; use a SH/SZ symbol`);
      }
      const level = String(values.level ?? "d");
      const fq = ADJUST[String(values.adjust)] ?? "f";
      return {
        url: `${BIYING_BASE_URL}/hsstock/history/${indicator}/${code}/${level}/${fq}/${key}?lt=${values.limit ?? 120}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse, p) => ({
      rows: await fetchResponse.json(),
      symbol: toBiyingCode(String(p.symbol)),
      level: p.level,
      limit: p.limit,
    }),
    parse: (body) => {
      const record =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      const raw = record !== undefined && Array.isArray(record.rows) ? record.rows : body;
      const symbol = record === undefined ? undefined : toTrimmedString(record.symbol);
      const parsed = parseBiyingIndicator(raw, indicator);
      return {
        indicator,
        level: record?.level ?? "d",
        ...(symbol === undefined ? {} : { symbol }),
        rows: parsed.rows.slice(-Number(record?.limit ?? 120)),
      };
    },
  });
}

export const biyingIndicatorEndpoints: EndpointDefinition[] = (
  ["macd", "kdj", "ma", "boll"] as const
).map((indicator) => createBiyingIndicatorEndpoint(indicator));
