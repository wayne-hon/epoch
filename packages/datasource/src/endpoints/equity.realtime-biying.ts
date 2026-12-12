import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import { parseBiyingRealtimeSnapshot } from "./cn.bse-biying";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingCode,
} from "./equity.daily-biying";
import { RESEARCH_USER_AGENT, toTrimmedString } from "./shared";

/**
 * 沪深实时快照（必盈 `/hsstock/real/time/{code}/{licence}`）。
 *
 * 这是必盈「实时行情」的第二条路径：`/hsrl/ssjy` 之外还存在
 * `/hsstock/real/time`，两者字段同构（`pe,ud,pc,zf,tr,pb_ratio,p,o,h,l,yc,cje,v,pv,t`），
 * 但后者多给 `pb_ratio`（市净率）。实测（2026-12-09，601857）：
 * `p=12.82, yc=12.54, ud=0.28, pc=2.2329, pv=118,386,823`（与 `v=1,183,868` 手 ×100 一致）。
 *
 * 归一化复用北交所快照解析器（同一响应契约），能力仍挂 `quote.snapshot.cn`，
 * 作为该能力的第二个必盈成员：两者互为主备，链路里按声明顺序排列。
 */

export const BIYING_REALTIME_ENDPOINT_ID = "cn.equity.quote_realtime_biying";
export const BIYING_REALTIME_URL = `${BIYING_BASE_URL}/hsstock/real/time`;

const response = z.object({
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
  volume: z.number().nonnegative().optional(),
  time: z.string().optional(),
});

export function createBiyingRealtimeEndpoint(
  options: BiyingCredentialOptions = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);

  return defineEndpoint({
    id: BIYING_REALTIME_ENDPOINT_ID,
    title: "沪深实时快照（必盈数据 hsstock/real/time）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_REALTIME_URL,
    params: z.object({
      symbol: z
        .string()
        .regex(/^\d{6}(?:\.(?:SH|SZ|BJ))?$/i, 'symbol must look like "601857" or "601857.SH"'),
    }),
    sampleParams: { symbol: "601857.SH" },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 2,
    authRequired: true,
    tier: "probation",
    capability: "quote.snapshot.cn",
    vendor: "biying",
    notes:
      "GET /hsstock/real/time/{code}.{market}/{licence}。字段同 /hsrl/ssjy 并额外给 pb_ratio：p/yc/ud/pc/zf/tr/pb_ratio/cje/v/pv/t；pc/zf/tr 百分数→比率，pv 为精确股数（v 手×100 兜底），t 为 +08:00 ISO。作为 quote.snapshot.cn 的第二个必盈成员（与 cn.equity.quote_biying 互为主备）。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_REALTIME_ENDPOINT_ID);
      const code = toBiyingCode(String(values.symbol));
      return {
        url: `${BIYING_REALTIME_URL}/${code}/${key}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse) => ({
      body: await fetchResponse.json(),
      symbol: symbolFromUrl(fetchResponse),
    }),
    parse: (body) => {
      const record =
        body !== null && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : undefined;
      const raw = record !== undefined && record.body !== undefined ? record.body : body;
      const symbol = record === undefined ? undefined : toTrimmedString(record.symbol);
      const parsed = parseBiyingRealtimeSnapshot(raw, BIYING_REALTIME_ENDPOINT_ID);
      return symbol === undefined ? parsed : { ...parsed, symbol };
    },
  });
}

function symbolFromUrl(fetchResponse: unknown): string | undefined {
  const url = (fetchResponse as { url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  const match = /\/(\d{6}\.(?:SH|SZ|BJ))\//.exec(new URL(url).pathname);
  return match?.[1];
}

export const biyingRealtimeEndpoint: EndpointDefinition = createBiyingRealtimeEndpoint();
