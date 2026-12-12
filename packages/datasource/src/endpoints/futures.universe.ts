import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  expectArray,
  expectRecord,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * 期货合约列表（东财 push2 clist，`fs=m:113` 全市场期货）。
 *
 * 返回合约代码（如 `br2612`、`brs` 次主连、`brm` 主连）、名称与最新价。
 * 东财的期货代码不含交易所前缀，先用 `exchange=CNF`（中国期货市场）落下，
 * 交易所细分与主力连续规则在后续批次补齐；本轮的用途是把期货纳入标的与
 * 覆盖矩阵，而不是伪造合约归属。
 */
const FIELDS = "f12,f14,f2,f13";
const EASTMONEY_UT = "bd1d9ddb04089700cf9c27f6f7426281";
const FUTURES_FILTER = "m:113";

const params = z.object({
  page: z.coerce.number().int().min(1).max(10).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
});

const response = z.object({
  total: z.number().int().nonnegative(),
  contracts: z.array(
    z.object({
      code: z.string().min(2),
      name: z.string().min(1),
      price: z.number().nonnegative().nullable(),
    }),
  ),
});

export const futuresUniverseEndpoint = defineEndpoint({
  id: "cn.futures.universe_eastmoney",
  title: "期货合约列表（东财 clist m:113，分页）",
  category: "alternative",
  provider: "eastmoney",
  sourceUrl: "https://push2.eastmoney.com/api/qt/clist/get",
  params,
  sampleParams: { page: 1, pageSize: 100 },
  response,
  rateLimitClass: "eastmoney_push2",
  cacheTtlSec: 300,
  authRequired: false,
  tier: "probation",
  notes:
    "`fs=m:113` 覆盖国内期货全市场（实测 total=278，含主连/次主连/月度合约）；代码无交易所前缀（f13 恒为 113），本轮统一 exchange=CNF，交易所细分待后续。价格 f2 缺失为 null。push2 类接口必须串行并冷却 >=1200ms。",
  buildRequest: (values) => {
    const query = new URLSearchParams({
      pn: String(values.page),
      pz: String(values.pageSize),
      po: "1",
      np: "1",
      ut: EASTMONEY_UT,
      fltt: "2",
      invt: "2",
      fid: "f3",
      fs: FUTURES_FILTER,
      fields: FIELDS,
    });
    return {
      url: `https://push2.eastmoney.com/api/qt/clist/get?${query.toString()}`,
      headers: upstreamHeaders("https://quote.eastmoney.com/"),
    };
  },
  rows: (data) => {
    const payload = data as { contracts?: unknown };
    return Array.isArray(payload.contracts) ? payload.contracts.length : 0;
  },
  parse: (raw) => {
    const root = expectRecord(raw, "eastmoney futures clist");
    const data = expectRecord(root.data, "eastmoney futures clist .data");
    const total = toFiniteNumber(data.total) ?? 0;
    const diff = expectArray(data.diff, "eastmoney futures clist .data.diff");
    const contracts = diff.map((row) => {
      const record = expectRecord(row, "eastmoney futures row");
      const code = toTrimmedString(record.f12);
      const name = toTrimmedString(record.f14);
      if (!code) throw new Error("eastmoney futures row is missing f12 (code)");
      if (!name) throw new Error(`eastmoney futures row ${code} is missing f14 (name)`);
      const price = toFiniteNumber(record.f2);
      return { code, name, price: price === undefined || price <= 0 ? null : price };
    });
    return { total, contracts };
  },
});
