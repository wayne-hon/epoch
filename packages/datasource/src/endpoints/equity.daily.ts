import { z } from "zod";
import { defineEndpoint } from "../definition";
import {
  eastmoneySecid,
  expectArray,
  expectRecord,
  toExchangeSymbol,
  toFiniteNumber,
  toTrimmedString,
  upstreamHeaders,
} from "./shared";

/**
 * Daily OHLCV bars from Eastmoney `push2his` kline.
 *
 * `fqt` selects the adjustment: 0 = raw, 1 = forward-adjusted (qfq), 2 =
 * backward-adjusted (hfq). Forward-adjusted prices are recomputed after every
 * corporate action, so they are *not* point-in-time — the caveat lives in
 * `notes`. `lmt` caps the tail window, which is also what keeps the probe to
 * five bars instead of thousands.
 *
 * Registered `blocked`: the current egress IP is inside an Eastmoney WAF ban
 * (connection reset, `UND_ERR_SOCKET`). Execution is refused; the parser is
 * covered offline so the endpoint can be promoted by one successful probe.
 */

const FQT_BY_ADJUST = { none: 0, qfq: 1, hfq: 2 } as const;

const params = z.object({
  symbol: z
    .string()
    .regex(/^\d{6}(?:\.(?:SH|SZ|BJ))?$/, 'symbol must look like "600519" or "600519.SH"'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(120),
  adjust: z.enum(["none", "qfq", "hfq"]).default("qfq"),
});

const bar = z.object({
  date: z.iso.date(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().nonnegative(),
});

const response = z.object({
  symbol: z.string().min(1),
  bars: z.array(bar),
});

/** `fields2` order is fixed by the request: f51..f58. */
const FIELDS2 = "f51,f52,f53,f54,f55,f56,f57,f58";

export const equityDailyEndpoint = defineEndpoint({
  id: "cn.equity.daily",
  title: "个股日线（东财 push2his）",
  category: "equity",
  provider: "eastmoney",
  sourceUrl: "https://push2his.eastmoney.com/api/qt/stock/kline/get",
  params,
  sampleParams: { symbol: "600519.SH", limit: 5 },
  response,
  rateLimitClass: "eastmoney_push2",
  cacheTtlSec: 300,
  authRequired: false,
  tier: "blocked",
  fallbacks: ["cn.equity.daily_tx"],
  notes:
    "默认前复权（fqt=1）：除权后历史价格会被追溯重算，非 PIT，回测需注意。volume 单位为手。bars 按日期升序，最多 limit 根（<=500）。2026-12-03 实测：出口 IP 被 push2his WAF 重置（UND_ERR_SOCKET），与 M12 灌数触发的封禁一致；恢复前拒绝直接执行，已配置 fallback → cn.equity.daily_tx（腾讯 qfq 日线，volume 转股、价格为 3 位小数），客户端/API 会标注「已降级」。",
  buildRequest: (values) => {
    const secid = eastmoneySecid(String(values.symbol));
    const fqt = FQT_BY_ADJUST[values.adjust as keyof typeof FQT_BY_ADJUST];
    const query = new URLSearchParams({
      secid,
      fields1: "f1,f2,f3,f4,f5,f6",
      fields2: FIELDS2,
      klt: "101",
      fqt: String(fqt),
      // `beg/end` keep the fallback chain honest: without them the request is a
      // tail window (`lmt`), so a fallback would silently return the wrong range.
      beg: values.from === undefined ? "0" : String(values.from).replaceAll("-", ""),
      end: values.to === undefined ? "20500101" : String(values.to).replaceAll("-", ""),
      lmt: String(values.limit),
    });
    return {
      url: `https://push2his.eastmoney.com/api/qt/stock/kline/get?${query.toString()}`,
      headers: upstreamHeaders("https://quote.eastmoney.com/"),
    };
  },
  parse: (raw) => {
    const root = expectRecord(raw, "eastmoney kline");
    const data = expectRecord(root.data, "eastmoney kline .data");
    const code = toTrimmedString(data.code);
    if (!code) throw new Error("eastmoney kline .data is missing code");
    const klines = expectArray(data.klines, "eastmoney kline .data.klines");

    const bars = klines.map((line, index) => {
      if (typeof line !== "string") {
        throw new Error(`eastmoney kline row ${index} is not a CSV string`);
      }
      const cells = line.split(",");
      if (cells.length < 6) {
        throw new Error(`eastmoney kline row ${index} has ${cells.length} fields, expected >=6`);
      }
      const [date, open, close, high, low, volume] = cells as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const numbers = [open, close, high, low, volume].map(toFiniteNumber);
      if (numbers.some((value) => value === undefined)) {
        throw new Error(`eastmoney kline row ${index} (${date}) has a non-numeric field`);
      }
      const [openValue, closeValue, highValue, lowValue, volumeValue] = numbers as [
        number,
        number,
        number,
        number,
        number,
      ];
      return {
        date,
        open: openValue,
        high: highValue,
        low: lowValue,
        close: closeValue,
        volume: Math.max(0, volumeValue),
      };
    });

    return { symbol: toExchangeSymbol(code), bars };
  },
});
