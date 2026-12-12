import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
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
  symbol: z
    .string()
    .regex(
      /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i,
      'symbol must look like "601857", "601857.SH" or "000001.SZ"',
    ),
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
    const date = toTrimmedString(record.t);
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
    read: async (fetchResponse) => ({
      rows: await fetchResponse.json(),
      symbol: symbolFromUrl(fetchResponse),
    }),
    parse: (body) => {
      const record =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      const raw = record !== undefined && Array.isArray(record.rows) ? record.rows : body;
      const symbol = record === undefined ? undefined : toTrimmedString(record.symbol);
      const parsed = parseBiyingMoneyflow(raw);
      return symbol === undefined ? parsed : { ...parsed, symbol };
    },
  });
}

function symbolFromUrl(fetchResponse: unknown): string | undefined {
  const url = (fetchResponse as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  try {
    for (const segment of new URL(url).pathname.split("/")) {
      if (/^\d{6}$/.test(segment)) return segment;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export const biyingMoneyflowEndpoint: EndpointDefinition = createBiyingMoneyflowEndpoint();
