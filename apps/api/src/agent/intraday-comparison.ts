import { defineTool } from "@epoch/agent";
import { z } from "zod";
import { IntradaySeriesSchema } from "../contracts/instruments";
import { resolveOverviewDatasourceClient } from "../services/market";
import {
  cnSymbol,
  evidenceTable,
  researchResult,
  sessionsThrough,
  shanghaiDay,
} from "./short-term";

const source = "cn.equity.intraday_today";
const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const move = (from: number | null, to: number | null) => (from && to ? to / from - 1 : null);
const parameters = z.object({
  symbols: z
    .array(cnSymbol)
    .min(2)
    .max(5)
    .refine((s) => new Set(s).size === s.length, "Use distinct symbols"),
  date: z.iso
    .date()
    .describe("Must be today's Shanghai date, never substitute a different session"),
  eventTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .describe("Observed Shanghai HH:MM, e.g. the first seal minute. Not seconds."),
  minutes: z
    .number()
    .int()
    .min(1)
    .max(30)
    .default(5)
    .describe("Minutes on each side of the event, no lunch bridging"),
});

export function intradayComparison() {
  return defineTool({
    name: "compare_intraday_event",
    label: "Intraday event comparison",
    description:
      "Compare 2–5 CN stocks around one observed event today. Exact minute marks only, before/after fractional moves. Missing, stale and pending points are null. Not proof of order flow, causal links or second-level sequence.",
    parameters,
    execute: async ({ symbols, date, eventTime, minutes }) => {
      const now = Date.now();
      const meta = { date, source, eventTime, minutes, asOf: new Date(now).toISOString() };
      if (date !== shanghaiDay(now) || sessionsThrough(date, 1)[0] !== date)
        return researchResult({ ...meta, status: "today_only" });
      const event = Number(eventTime.slice(0, 2)) * 60 + Number(eventTime.slice(3));
      const session = [
        [570, 690],
        [780, 900],
      ].find(([a, b]) => event >= a! && event <= b!);
      if (!session) return researchResult({ ...meta, status: "outside_session" });
      const stamp = (minute: number) => Date.parse(`${date}T${clock(minute)}:00+08:00`);
      if (stamp(event) > now) return researchResult({ ...meta, status: "not_ready" });
      const mark = (minute: number) =>
        minute < session[0]! || minute > session[1]! || stamp(minute) > now ? null : clock(minute);
      const before = mark(event - minutes),
        after = mark(event + minutes);
      const client = resolveOverviewDatasourceClient();
      const rows = await Promise.all(
        symbols.map(async (symbol) => {
          const missing = {
            symbol,
            price: null,
            beforePrice: null,
            afterPrice: null,
            beforeMove: null,
            afterMove: null,
          };
          try {
            const feed = IntradaySeriesSchema.parse(
              (await client.run(source, { symbol }, { timeoutMs: 7000 })).data,
            );
            if (feed.date !== date || feed.symbol !== symbol)
              return { ...missing, status: "misaligned" };
            const priceAt = (time: string | null) => {
              const points = feed.points.filter((p) => p.time === time);
              return points.length === 1 ? points[0]!.price : null;
            };
            const price = priceAt(eventTime),
              beforePrice = priceAt(before),
              afterPrice = priceAt(after);
            const beforeMove = move(beforePrice, price),
              afterMove = move(price, afterPrice);
            return {
              symbol,
              price,
              beforePrice,
              afterPrice,
              beforeMove,
              afterMove,
              status: !price ? "missing_event" : beforePrice && afterPrice ? "ok" : "partial",
            };
          } catch {
            return { ...missing, status: "unavailable" };
          }
        }),
      );
      const count = (key: "beforeMove" | "afterMove") => rows.filter((r) => r[key] !== null).length;
      const comparable = { before: count("beforeMove"), after: count("afterMove") };
      const status = rows.every((r) => r.status === "ok")
        ? "ok"
        : Math.max(comparable.before, comparable.after) >= 2
          ? "partial"
          : "insufficient_overlap";
      return researchResult(
        { ...meta, status, before, after, comparable, rows },
        evidenceTable(
          source,
          `${date} ${before ?? eventTime}`,
          `${date} ${after ?? eventTime}`,
          rows.length,
          rows.length,
          [
            { label: "symbol", format: "symbol" },
            { label: "beforeMove", format: "percent" },
            { label: eventTime, format: "number" },
            { label: "afterMove", format: "percent" },
          ],
          rows.map((r) => [r.symbol, r.beforeMove, r.price, r.afterMove]),
        ),
      );
    },
  });
}
