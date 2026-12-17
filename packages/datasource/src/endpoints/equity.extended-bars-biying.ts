import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  BIYING_MAX_WINDOW_MS,
  type BiyingCredentialOptions,
  biyingHistoryPath,
  createBiyingKeyResolver,
  parseBiyingDaily,
  requireBiyingKey,
  resolveBiyingDailyWindow,
  shanghaiDateOf,
  toBiyingCode,
} from "./equity.daily-biying";
import { RESEARCH_USER_AGENT } from "./shared";

/**
 * 周/月/年 K 线（必盈 `/hsstock/history/{code}.{market}/{level}/{fq}/{licence}`）。
 *
 * 与日线同一路径、同一响应形状（`[{a,c,h,l,o,pc,sf,t,v}]`），只有 `level` 变成
 * `w` / `m` / `y`。实测（2026-12-09，601857）：周 978 根、月 230 根、年 20 根，
 * 升序返回，`t` 是厂商周期标签，可能是周日，不是实际交易时钟。
 *
 * 复权与窗口规则完全复用日线：`fq` = f/b/n，`st`/`et` 闭区间，不传窗口时由端点
 * 自行推导（默认 120 根）。归一化复用 `parseBiyingDaily`——三种周期共用一套
 * bar 契约，避免第二个解析器引入口径漂移。
 */

type BarLevel = "w" | "m" | "y";

export interface ExtendedBarsVariant {
  level: BarLevel;
  id: string;
  capability: string;
  title: string;
  periodDays: number;
}

export const BIYING_EXTENDED_BARS: readonly ExtendedBarsVariant[] = [
  {
    level: "w",
    id: "cn.equity.weekly_biying",
    capability: "equity.weekly.cn",
    title: "个股周线（必盈数据 history，前复权）",
    periodDays: 7,
  },
  {
    level: "m",
    id: "cn.equity.monthly_biying",
    capability: "equity.monthly.cn",
    title: "个股月线（必盈数据 history，前复权）",
    periodDays: 31,
  },
  {
    level: "y",
    id: "cn.equity.yearly_biying",
    capability: "equity.yearly.cn",
    title: "个股年线（必盈数据 history，前复权）",
    periodDays: 366,
  },
];

const params = z.object({
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
      'symbol must look like "601857", "601857.SH" or "000001.SZ"',
    ),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(120),
  adjust: z.enum(["forward", "qfq", "backward", "hfq", "none"]).default("forward"),
});

const bar = z.object({
  date: z.iso.date(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  volume: z.number().nonnegative(),
  amount: z.number().nonnegative().optional(),
});

const response = z.object({
  symbol: z.string().min(1).optional(),
  interval: z.enum(["1w", "1M", "1y"]),
  bars: z.array(bar),
});

const INTERVAL_BY_LEVEL: Record<BarLevel, "1w" | "1M" | "1y"> = { w: "1w", m: "1M", y: "1y" };

/** Vendor `fq` codes, mirroring the daily endpoint aliases. */
const ADJUST_BY_NAME: Record<string, "f" | "b" | "n"> = {
  forward: "f",
  qfq: "f",
  backward: "b",
  hfq: "b",
  none: "n",
};

export function createBiyingExtendedBarsEndpoint(
  variant: ExtendedBarsVariant,
  options: BiyingCredentialOptions & { now?: () => number } = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: variant.id,
    title: variant.title,
    category: "equity",
    provider: "biying",
    sourceUrl: `${BIYING_BASE_URL}/hsstock/history`,
    params,
    sampleParams: { symbol: "601857.SH", limit: 12 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 900,
    authRequired: true,
    tier: "probation",
    capability: variant.capability,
    vendor: "biying",
    notes:
      `与日线同一上游路径，level=${variant.level}（周/月/年）。实测 601857：周 978 根 / 月 230 / 年 20，升序、t 是周期标签而非交易时钟。` +
      "窗口默认从 limit 推导并限制 10 年；复权 f/b/n；归一化复用日线解析器（同一 bar 契约）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, variant.id);
      const window = resolveBiyingDailyWindow(values, now());
      const { toMs } = window;
      const span = Math.min(3652, (Number(values.limit ?? 120) + 1) * variant.periodDays);
      const fromMs = values.from ? window.fromMs : toMs - span * 86400000;
      const fq = ADJUST_BY_NAME[String(values.adjust)] ?? "f";
      const code = toBiyingCode(String(values.symbol));
      const query = new URLSearchParams({
        st: shanghaiDateOf(fromMs).replaceAll("-", ""),
        et: shanghaiDateOf(toMs).replaceAll("-", ""),
        lt: String(values.limit ?? 120),
      });
      return {
        url: `${biyingHistoryPath(code)}/${variant.level}/${fq}/${key}?${query.toString()}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse, p) => {
      const rows = await fetchResponse.json();
      return { rows, symbol: toBiyingCode(String(p.symbol)), limit: p.limit };
    },
    parse: (body) => {
      const record =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      const parsed = parseBiyingDaily(body);
      return {
        interval: INTERVAL_BY_LEVEL[variant.level],
        ...(parsed.symbol === undefined ? {} : { symbol: parsed.symbol }),
        bars: parsed.bars.slice(-Number(record?.limit ?? 120)),
      };
    },
  });
}

export const biyingExtendedBarsEndpoints: EndpointDefinition[] = BIYING_EXTENDED_BARS.map(
  (variant) => createBiyingExtendedBarsEndpoint(variant),
);

/** Guard: the window helper is shared with the daily endpoint; keep the cap exported. */
export const BIYING_EXTENDED_MAX_WINDOW_MS = BIYING_MAX_WINDOW_MS;
