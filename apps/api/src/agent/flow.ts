import { defineTool } from "@epoch/agent";
import { z } from "zod";
import { resolveOverviewDatasourceClient } from "../services/market";
import { closedSessions, cnSymbol, evidenceTable, feedIssue, researchResult } from "./short-term";

const source = "equity.moneyflow.cn";
const sides = z.object({ buy: z.number().nonnegative(), sell: z.number().nonnegative() });
const row = z.object({
  date: z.iso.date(),
  active: sides,
  buckets: z.object({ superLarge: sides, large: sides, medium: sides, small: sides }),
});
const feed = z.object({ symbol: z.string().optional(), rows: z.array(z.unknown()) });
type Flow = z.infer<typeof row>;

function measure({ date, active, buckets }: Flow) {
  const turnover = active.buy + active.sell;
  if (!turnover) return null;
  for (const side of ["buy", "sell"] as const) {
    const sum = Object.values(buckets).reduce((n, b) => n + b[side], 0);
    if (Math.abs(sum - active[side]) > Math.max(1, active[side] * 1e-6)) return null;
  }
  const delta = (b: Flow["active"]) => b.buy - b.sell;
  const largeDelta = delta(buckets.superLarge) + delta(buckets.large);
  return {
    date,
    buy: active.buy,
    sell: active.sell,
    turnover,
    activeDelta: delta(active),
    pressure: delta(active) / turnover,
    largeDelta,
    largePressure: largeDelta / turnover,
    superLargeDelta: delta(buckets.superLarge),
    smallDelta: delta(buckets.small),
  };
}

export function flowTool() {
  return defineTool({
    name: "inspect_active_flow",
    label: "Active trade pressure",
    description:
      "Daily CN active buy and sell amounts (CNY) by order size for ONE symbol, completed sessions only. Pressure=(active buy−sell)/(buy+sell); large includes super-large. Not investor identity or capital inflows. Check gaps before inferring persistence.",
    parameters: z.object({
      symbol: cnSymbol,
      date: z.iso.date().optional().describe("Last closed session, not a live feed"),
      sessions: z.number().int().min(1).max(20).default(5),
    }),
    execute: async ({ symbol, date, sessions }) => {
      const now = Date.now(),
        days = closedSessions(date, now, sessions);
      const from = days[0],
        to = days.at(-1);
      if (!from || !to) return researchResult({ date, status: "not_closed_session" });
      const meta = {
        symbol,
        from,
        to,
        source,
        asOf: new Date(now).toISOString(),
        retrospective: true,
      };
      let data: z.infer<typeof feed>;
      try {
        data = feed.parse(
          (
            await resolveOverviewDatasourceClient().run(
              source,
              { symbol, from, to, limit: sessions },
              { timeoutMs: 9000 },
            )
          ).data,
        );
      } catch (error) {
        return researchResult({
          ...meta,
          status: "unavailable",
          reason: feedIssue(error).code,
          feedFailure: feedIssue(error),
        });
      }
      if (data.symbol && data.symbol !== symbol && data.symbol !== symbol.slice(0, 6))
        return researchResult({ ...meta, status: "misaligned" });
      const daily = new Map<string, ReturnType<typeof measure>>();
      for (const raw of data.rows) {
        const parsed = row.safeParse(raw);
        if (!parsed.success || !days.includes(parsed.data.date)) continue;
        const d = parsed.data.date;
        daily.set(d, daily.has(d) ? null : measure(parsed.data));
      }
      const rows = days.flatMap((day) => daily.get(day) ?? []);
      const missing = days.filter((day) => !daily.get(day));
      const sum = rows.reduce((n, r) => n + r.turnover, 0);
      return researchResult(
        {
          ...meta,
          status: !rows.length ? "unavailable" : missing.length ? "partial" : "ok",
          missing,
          rows,
          positiveDays: rows.filter((r) => r.pressure > 0).length,
          largePositiveDays: rows.filter((r) => r.largePressure > 0).length,
          weightedPressure: sum ? rows.reduce((n, r) => n + r.activeDelta, 0) / sum : null,
          basis:
            "Observed days only. Order size is not account type; active trade imbalance, not net capital inflow. No auction or intraday inference.",
        },
        rows.length
          ? evidenceTable(
              `${symbol} · ${source}`,
              from,
              to,
              days.length,
              rows.length,
              [
                { label: "sessionDate", format: "text" },
                { label: "activeDelta", format: "number" },
                { label: "pressure", format: "percent" },
                { label: "largeDelta", format: "number" },
                { label: "largePressure", format: "percent" },
                { label: "smallDelta", format: "number" },
              ],
              rows.map((r) => [
                r.date,
                r.activeDelta,
                r.pressure,
                r.largeDelta,
                r.largePressure,
                r.smallDelta,
              ]),
            )
          : undefined,
      );
    },
  });
}
