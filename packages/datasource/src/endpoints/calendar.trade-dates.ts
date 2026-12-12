import { z } from "zod";
import { defineEndpoint } from "../definition";
import { expectArray, expectRecord, toTrimmedString, upstreamHeaders } from "./shared";

/**
 * Shenzhen Stock Exchange monthly trading calendar.
 *
 * `monthList` is a small public JSON endpoint (with `Referer` required) that
 * returns one entry per natural day of the requested month, with `jybz: "1"`
 * marking a trading day. It is the cheapest reliable way to answer "is this a
 * trading day" for the A-share calendar without shipping a holiday table.
 *
 * Normalised shape: `{ month, days: [{ date, trading }] }`.
 */

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

const params = z.object({
  month: z.string().regex(MONTH_PATTERN, 'month must be "YYYY-MM"'),
});

const response = z.object({
  month: z.string().regex(MONTH_PATTERN),
  days: z.array(
    z.object({
      date: z.iso.date(),
      trading: z.boolean(),
    }),
  ),
});

export const tradeDatesEndpoint = defineEndpoint({
  id: "cn.calendar.trade_dates",
  title: "深交所交易日历（按自然月）",
  category: "market",
  provider: "szse",
  sourceUrl: "https://www.szse.cn/api/report/exchange/onepersistenthour/monthList",
  params,
  sampleParams: { month: "2025-11" },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 3_600,
  authRequired: false,
  tier: "certified",
  notes:
    "深交所官方月历：jybz=1 为交易日，0 为休市；date 是自然日而非交易日。需 Referer。月历在一个月内基本不变，缓存 1h。",
  buildRequest: (values) => ({
    url: `https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=${encodeURIComponent(String(values.month))}`,
    headers: upstreamHeaders("https://www.szse.cn/"),
  }),
  parse: (raw) => {
    const root = expectRecord(raw, "szse monthList");
    const rows = expectArray(root.data, "szse monthList .data");
    if (rows.length === 0) {
      throw new Error("szse monthList returned no calendar rows for the requested month");
    }

    const days = rows.map((row) => {
      const record = expectRecord(row, "szse monthList day");
      const date = toTrimmedString(record.jyrq);
      if (!date) throw new Error("szse monthList day is missing jyrq (date)");
      return { date, trading: toTrimmedString(record.jybz) === "1" };
    });
    days.sort((left, right) => left.date.localeCompare(right.date));

    // `parse` sees only the body, so the month is derived from the rows; the
    // requested month is echoed by the first date (empty months are rejected above).
    const month = (days[0] as { date: string }).date.slice(0, 7);
    if (!MONTH_PATTERN.test(month)) {
      throw new Error(`szse monthList returned an unparseable date "${days[0]?.date ?? ""}"`);
    }
    return { month, days };
  },
});
