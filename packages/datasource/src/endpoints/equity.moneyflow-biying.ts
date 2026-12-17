import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  biyingStockSymbol,
  createBiyingKeyResolver,
  normaliseBiyingBarDate,
  requireBiyingKey,
  resolveBiyingDailyWindow,
  shanghaiDateOf,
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
 * 资金流日线（必盈 `/hsstock/history/transaction/{bare}/{licence}?st&et`）。
 *
 * 实测（2026-12-09，601857，7 个交易日 / 14.6 KB）：每行按**订单规模**拆分
 * 主动买/主动卖成交额与成交量。字段是厂商缩写，本端点先验证了口径再归一化：
 *
 * - `zm` = 主动（active），`bdm` = 被动（passive）；后缀 `td` 特大单、`dd` 大单、
 *   `zd` 中单、`xd` 小单、`lj` 合计；
 * - 恒等式实测成立：`zmbtdcje + zmbddcje + zmbzdcje + zmbxdcje = zmbljcje`
 *   （601857 2026-12-08：73.1M + 103.3M + 239.1M + 179.3M = 594.8M = `zmbljcje`），
 *   卖出侧同样成立（= `zmsljcje`）；
 * - `bdm*` 与对方 `zm*` 对称（被动买合计 = 主动卖合计），本端点**不重复输出**被动侧；
 * - `jlr*` 系列四个数相加恰好为 0（实测），语义无法从厂商文档确认 →
 *   **不输出**，避免把猜測定性成"净流入"。
 *
 * 归一化：`{ date, active: { buy, sell, net }, buckets: { superLarge, large, medium,
 * small } }`，金额单位元、成交量单位股，net = buy − sell（可负）。
 */

export const BIYING_MONEYFLOW_ENDPOINT_ID = "cn.equity.moneyflow_biying";
export const BIYING_MONEYFLOW_PATH = "/hsstock/history/transaction";
export const BIYING_MONEYFLOW_URL = `${BIYING_BASE_URL}${BIYING_MONEYFLOW_PATH}`;

const params = z.object({
  symbol: biyingStockSymbol,
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(120),
});

const bucket = z.object({
  /** 主动买成交额（元）。 */
  buy: z.number().nonnegative(),
  /** 主动卖成交额（元）。 */
  sell: z.number().nonnegative(),
  /** 主动买成交量（股）。 */
  buyVolume: z.number().nonnegative(),
  /** 主动卖成交量（股）。 */
  sellVolume: z.number().nonnegative(),
});

const row = z.object({
  date: z.iso.date(),
  active: z.object({
    buy: z.number().nonnegative(),
    sell: z.number().nonnegative(),
    net: z.number(),
  }),
  buckets: z.object({
    superLarge: bucket,
    large: bucket,
    medium: bucket,
    small: bucket,
  }),
});

const response = z.object({ symbol: z.string().optional(), rows: z.array(row) });

// Vendor field name = "zm" + side ("b"/"s") + size + ("cje" amount | "cjl" volume):
// zmbtdcje / zmbddcje / zmbzdcje / zmbxdcje and zmstdcje / zmsddcje / zmszdcje / zmsxdcje.
const BUY_PREFIX = { superLarge: "btd", large: "bdd", medium: "bzd", small: "bxd" } as const;
const SELL_PREFIX = { superLarge: "std", large: "sdd", medium: "szd", small: "sxd" } as const;

export function parseBiyingMoneyflow(raw: unknown): { rows: z.infer<typeof row>[] } {
  const items = expectArray(raw, `${BIYING_MONEYFLOW_ENDPOINT_ID} body`);
  const rows: z.infer<typeof row>[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (record === undefined) continue;
    const text = toTrimmedString(record.t);
    const date = normaliseBiyingBarDate(
      text?.replace(/[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/, ""),
    );
    const buyTotal = toFiniteNumber(record.zmbljcje);
    const sellTotal = toFiniteNumber(record.zmsljcje);
    if (date === undefined || buyTotal === undefined || sellTotal === undefined) continue;

    const bucketOf = (buyPrefix: string, sellPrefix: string): z.infer<typeof bucket> | null => {
      const buy = toFiniteNumber(record[`zm${buyPrefix}cje`]);
      const sell = toFiniteNumber(record[`zm${sellPrefix}cje`]);
      const buyVolume = toFiniteNumber(record[`zm${buyPrefix}cjl`]);
      const sellVolume = toFiniteNumber(record[`zm${sellPrefix}cjl`]);
      if (
        buy === undefined ||
        sell === undefined ||
        buyVolume === undefined ||
        sellVolume === undefined
      ) {
        return null;
      }
      return { buy, sell, buyVolume, sellVolume };
    };

    const buckets = {
      superLarge: bucketOf(BUY_PREFIX.superLarge, SELL_PREFIX.superLarge),
      large: bucketOf(BUY_PREFIX.large, SELL_PREFIX.large),
      medium: bucketOf(BUY_PREFIX.medium, SELL_PREFIX.medium),
      small: bucketOf(BUY_PREFIX.small, SELL_PREFIX.small),
    };
    if (
      buckets.superLarge === null ||
      buckets.large === null ||
      buckets.medium === null ||
      buckets.small === null
    ) {
      continue;
    }
    rows.push({
      date,
      active: { buy: buyTotal, sell: sellTotal, net: buyTotal - sellTotal },
      buckets: {
        superLarge: buckets.superLarge,
        large: buckets.large,
        medium: buckets.medium,
        small: buckets.small,
      },
    });
  }
  if (items.length && !rows.length) throw new Error("No usable daily flows");
  rows.sort((left, right) => left.date.localeCompare(right.date));
  return { rows };
}

export function createBiyingMoneyflowEndpoint(
  options: BiyingCredentialOptions & { now?: () => number } = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: BIYING_MONEYFLOW_ENDPOINT_ID,
    title: "资金流日线（必盈数据 transaction，主动买卖按单笔规模拆分）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_MONEYFLOW_URL,
    params,
    sampleParams: { symbol: "601857.SH", limit: 5 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 900,
    authRequired: true,
    tier: "probation",
    capability: "equity.moneyflow.cn",
    vendor: "biying",
    notes:
      "GET /hsstock/history/transaction/{裸码}/{licence}?st&et（裸码，无市场后缀）。行内 zm=主动/bdm=被动，后缀 td 特大/dd 大/zd 中/xd 小/lj 合计。" +
      "实测恒等式 zmbtd+zmbdd+zmbzd+zmbxd = zmblj（买侧）与卖侧同样成立；bdm 与对方 zm 对称，不重复输出；jlr* 四项相加为 0、语义未确认，不输出。" +
      "金额元、成交量股，net=buy−sell 可负；按日期升序。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_MONEYFLOW_ENDPOINT_ID);
      const { fromMs, toMs } = resolveBiyingDailyWindow(values, now());
      if (toMs - fromMs >= 365 * 86400000)
        throw new Error("Flow history spans at most 365 calendar days");
      const code = toBiyingCode(String(values.symbol)).replace(/\.(SH|SZ|BJ)$/, "");
      const query = new URLSearchParams({
        st: shanghaiDateOf(fromMs).replaceAll("-", ""),
        et: shanghaiDateOf(toMs).replaceAll("-", ""),
      });
      return {
        url: `${BIYING_MONEYFLOW_URL}/${code}/${key}?${query.toString()}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (r, p) => ({
      rows: await r.json(),
      from: p.from,
      to: p.to,
      limit: p.limit,
      symbol: toBiyingCode(String(p.symbol)),
    }),
    parse: (body) => {
      const wrapper = asRecord(body);
      if (!wrapper) return parseBiyingMoneyflow(body);
      const { rows } = parseBiyingMoneyflow(wrapper.rows);
      const from = toTrimmedString(wrapper.from),
        to = toTrimmedString(wrapper.to);
      if (rows.some((r) => (from && r.date < from) || (to && r.date > to)))
        throw new Error("Flow date outside request");
      if (new Set(rows.map((r) => r.date)).size !== rows.length)
        throw new Error("Ambiguous daily flow");
      return { symbol: wrapper.symbol, rows: rows.slice(-Number(wrapper.limit)) };
    },
  });
}

export const biyingMoneyflowEndpoint: EndpointDefinition = createBiyingMoneyflowEndpoint();
