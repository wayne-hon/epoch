import { z } from "zod";
import { defineEndpoint, type EndpointDefinition } from "../definition";
import {
  BIYING_BASE_URL,
  type BiyingCredentialOptions,
  biyingSymbolFromResponseUrl,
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
 * 涨跌停价历史（必盈 `/hsstock/stopprice/history/{code}/{licence}?st&et`）。
 *
 * 实测（2026-12-08，601857）：裸 JSON 数组 6 行 `{h: 涨停价, l: 跌停价,
 * t: "YYYY-MM-DD"}`，降序返回。正常交易日 h/l 严格大于 0 且 `h > l`；
 * 无涨跌幅限制（新股/退市整理）的日期厂商可能给出 h=l=0 或缺失 → 该行丢弃并计数。
 *
 * 归一化：`{ symbol?, rows: [{ date, limitUp, limitDown }] }`，升序。
 */

export const BIYING_STOPPRICE_ENDPOINT_ID = "cn.equity.stopprice_biying";
export const BIYING_STOPPRICE_PATH = "/hsstock/stopprice/history";
export const BIYING_STOPPRICE_URL = `${BIYING_BASE_URL}${BIYING_STOPPRICE_PATH}`;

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

const row = z.object({
  date: z.iso.date(),
  limitUp: z.number().positive(),
  limitDown: z.number().positive(),
});

const response = z.object({
  symbol: z.string().optional(),
  rows: z.array(row),
});

export function parseBiyingStopprice(raw: unknown): z.infer<typeof response> {
  const items = expectArray(raw, `${BIYING_STOPPRICE_ENDPOINT_ID} body`);
  const byDate = new Map<string, z.infer<typeof row>>();
  let skipped = 0;
  for (const item of items) {
    const record = asRecord(item);
    const date = record === undefined ? undefined : toTrimmedString(record.t);
    const limitUp = record === undefined ? undefined : toFiniteNumber(record.h);
    const limitDown = record === undefined ? undefined : toFiniteNumber(record.l);
    if (date === undefined || limitUp === undefined || limitDown === undefined) {
      skipped += 1;
      continue;
    }
    if (!(limitUp > 0) || !(limitDown > 0) || limitUp <= limitDown) {
      skipped += 1;
      continue;
    }
    byDate.set(date, { date, limitUp, limitDown });
  }
  if (byDate.size === 0 && items.length > 0) {
    throw new Error(
      `${BIYING_STOPPRICE_ENDPOINT_ID} returned ${items.length} rows but none were usable (${skipped} skipped)`,
    );
  }
  return { rows: [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date)) };
}

export function createBiyingStoppriceEndpoint(
  options: BiyingCredentialOptions & { now?: () => number } = {},
): EndpointDefinition {
  const resolveKey = createBiyingKeyResolver(options);
  const now = options.now ?? Date.now;

  return defineEndpoint({
    id: BIYING_STOPPRICE_ENDPOINT_ID,
    title: "涨跌停价历史（必盈数据 stopprice）",
    category: "equity",
    provider: "biying",
    sourceUrl: BIYING_STOPPRICE_URL,
    params,
    sampleParams: { symbol: "601857.SH", from: "2026-12-01", to: "2026-12-08", limit: 10 },
    response,
    rateLimitClass: "vendor",
    cacheTtlSec: 3600,
    authRequired: true,
    tier: "probation",
    capability: "equity.stopprice.cn",
    vendor: "biying",
    notes:
      "GET /hsstock/stopprice/history/{code}/{licence}?st=YYYYMMDD&et=YYYYMMDD（裸码+市场后缀）。实测数组 [{h:涨停价,l:跌停价,t}]，降序返回，归一化升序。" +
      "无涨跌幅限制的日期（新股/退市整理）会出现 h/l<=0 或 h<=l，整行丢弃并计数，不伪造 0。",
    buildRequest: (values) => {
      const key = requireBiyingKey(resolveKey, BIYING_STOPPRICE_ENDPOINT_ID);
      const { fromMs, toMs } = resolveBiyingDailyWindow(values, now());
      const code = toBiyingCode(String(values.symbol));
      const query = new URLSearchParams({
        st: shanghaiDateOf(fromMs).replaceAll("-", ""),
        et: shanghaiDateOf(toMs).replaceAll("-", ""),
      });
      return {
        url: `${BIYING_STOPPRICE_URL}/${code}/${key}?${query.toString()}`,
        headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
      };
    },
    read: async (fetchResponse) => ({
      symbol: biyingSymbolFromResponseUrl(fetchResponse),
      rows: await fetchResponse.json(),
    }),
    parse: (body) => {
      const record = asRecord(body);
      const raw = record !== undefined && Array.isArray(record.rows) ? record.rows : body;
      const symbol = record === undefined ? undefined : toTrimmedString(record.symbol);
      const parsed = parseBiyingStopprice(raw);
      return symbol === undefined ? parsed : { ...parsed, symbol };
    },
  });
}

export const biyingStoppriceEndpoint: EndpointDefinition = createBiyingStoppriceEndpoint();
