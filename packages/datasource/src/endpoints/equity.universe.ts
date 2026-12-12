import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  expectArray,
  expectRecord,
  toExchangeSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * A-share universe from Eastmoney's `clist` rank table.
 *
 * One call returns at most 100 rows (`pz`), so a full-market snapshot is a
 * paginated walk owned by the caller (the interface layer executes exactly one
 * request per run; aggregation belongs to ingest). `total` is the market-wide
 * count the vendor reports, not the size of this page.
 *
 * The endpoint is registered `blocked`: on 2026-12-03 the current egress IP was
 * reset by the Eastmoney WAF (`UND_ERR_SOCKET`) before a single row arrived.
 * The parser below is written against the documented payload and exercised
 * offline by tests, so the endpoint can be promoted as soon as a probe passes.
 */

const A_SHARE_FILTER = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048";
const FIELDS = "f12,f14,f2,f20";
/** Public `ut` token the Eastmoney web grid sends; not a credential. */
const EASTMONEY_UT = "bd1d9ddb04089700cf9c27f6f7426281";

const params = z.object({
  page: z.coerce.number().int().min(1).max(50).default(1),
  /** Vendor cap is 100 rows per request. */
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
});

const symbolRow = z.object({
  symbol: z.string().min(1),
  name: z.string().min(1),
  price: z.number().nonnegative().nullable(),
  marketCap: z.number().nonnegative().nullable(),
});

const response = z.object({
  total: z.number().int().nonnegative(),
  symbols: z.array(symbolRow),
});

export const equityUniverseEndpoint = defineEndpoint({
  id: "cn.equity.universe",
  title: "A 股列表（东财 clist，分页）",
  category: "equity",
  provider: "eastmoney",
  sourceUrl: "https://push2.eastmoney.com/api/qt/clist/get",
  params,
  sampleParams: { page: 1, pageSize: 100 },
  response,
  rateLimitClass: "eastmoney_push2",
  cacheTtlSec: 60,
  authRequired: false,
  tier: "blocked",
  fallbacks: ["cn.equity.universe_sina"],
  notes:
    "东财 clist 单请求最多 100 条（pz<=100），全市场约 5000 只，需按 page 翻页聚合（接口层一次只发一个请求）。price 为最新价、marketCap 为总市值（元），停牌/缺失为 null；symbol 统一为 600519.SH 形式。2026-12-03 实测：出口 IP 被 push2 WAF 重置（UND_ERR_SOCKET），恢复前拒绝直接执行，已配置 fallback → cn.equity.universe_sina（新浪行情快照，无 total/总市值，按页翻到空数组）；东财 push2 类必须串行并冷却 >=1200ms。",
  buildRequest: (values) => {
    const page = Number(values.page);
    const pageSize = Number(values.pageSize);
    const query = new URLSearchParams({
      pn: String(page),
      pz: String(pageSize),
      po: "1",
      np: "1",
      ut: EASTMONEY_UT,
      fltt: "2",
      invt: "2",
      fid: "f3",
      fs: A_SHARE_FILTER,
      fields: FIELDS,
    });
    return {
      url: `https://push2.eastmoney.com/api/qt/clist/get?${query.toString()}`,
      headers: upstreamHeaders("https://quote.eastmoney.com/"),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "eastmoney clist");
    const data = expectRecord(root.data, "eastmoney clist .data");
    const total = toFiniteNumber(data.total) ?? 0;
    const diff = expectArray(data.diff, "eastmoney clist .data.diff");

    const symbols = diff.map((row) => {
      const record = expectRecord(row, "eastmoney clist row");
      const code = toTrimmedString(record.f12);
      const name = toTrimmedString(record.f14);
      if (!code) throw new Error("eastmoney clist row is missing f12 (code)");
      if (!name) throw new Error(`eastmoney clist row ${code} is missing f14 (name)`);
      return {
        symbol: toExchangeSymbol(code),
        name,
        price: toFiniteNumber(record.f2) ?? null,
        marketCap: toFiniteNumber(record.f20) ?? null,
      };
    });

    return { total: Math.trunc(total), symbols };
  },
});
