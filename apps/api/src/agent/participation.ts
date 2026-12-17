import { setTimeout as pause } from "node:timers/promises";
import { defineTool } from "@epoch/agent";
import { DatasourceError } from "@epoch/datasource";
import type { Db } from "@epoch/db";
import { z } from "zod";
import { type MinuteBar, MinuteBarsDataSchema } from "../contracts/instruments";
import { resolveOverviewDatasourceClient } from "../services/market";
import { selectSample } from "./prior-sample";
import {
  cnSymbol,
  evidenceTable,
  median,
  researchResult,
  sessionsThrough,
  shanghaiDay,
} from "./short-term";

const source = "equity.minute_bars.cn";
const slots = Array.from({ length: 48 }, (_, i) => {
  const m = (i < 24 ? 9 * 60 + 30 : 13 * 60) + ((i % 24) + 1) * 5;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
});
const mark = z
  .string()
  .refine(
    (value) => slots.includes(value),
    "Use a five-minute close in 09:35–11:30 or 13:05–15:00",
  );
const parameters = z.object({
  date: z.iso
    .date()
    .optional()
    .describe("Shanghai session; defaults to today. Recent 5m history only."),
  first: mark.default("09:45").describe("First completed checkpoint, Shanghai HH:MM"),
  until: mark
    .optional()
    .describe(
      "Later completed checkpoint. Defaults to the last elapsed 5m boundary, never a live bar",
    ),
  symbols: z
    .array(cnSymbol.refine((s) => !s.endsWith(".BJ"), "SH/SZ only"))
    .min(2)
    .max(9)
    .refine((s) => new Set(s).size === s.length, "Distinct symbols required")
    .optional()
    .describe("Fixed basket; omit to sample prior-day strong, weak and flat stocks"),
  perGroup: z.number().int().min(1).max(3).default(3),
});
type Stock = {
  symbol: string;
  name: string | null;
  priorReturn: number | null;
  priorClose: number | null;
  group: string;
};

function describeTape(
  stock: Stock,
  bars: MinuteBar[],
  days: string[],
  first: string,
  until: string,
) {
  const [, prior, date] = days;
  const map = new Map<string, MinuteBar>();
  for (const bar of bars) {
    const key = new Date(Date.parse(bar.time) + 28800000).toISOString().slice(0, 16);
    if (key > `${date}T${until}` || key < `${prior}T15:00`) continue;
    if (Date.parse(bar.time) % 60000 !== 0) return { status: "invalid_clock" } as const;
    if (map.has(key)) return { status: "duplicate" } as const;
    map.set(key, bar);
  }
  const previous = map.get(`${prior}T15:00`);
  if (!previous || !(previous.volume > 0)) return { status: "missing_prior" } as const;
  if (stock.priorClose !== null && Math.abs(previous.close - stock.priorClose) > 0.005)
    return { status: "prior_mismatch" } as const;
  const path = slots
    .slice(0, slots.indexOf(until) + 1)
    .flatMap((t) => map.get(`${date}T${t}`) ?? []);
  if (path.length !== slots.indexOf(until) + 1) return { status: "incomplete_path" } as const;
  if (path.some((b) => b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close)))
    return { status: "invalid_bar" } as const;
  const initial = path[0]!,
    early = path[slots.indexOf(first)]!,
    last = path.at(-1)!;
  if (!initial.volume || !early.volume || !last.volume) return { status: "no_trade" } as const;
  const open = initial.open;
  const high = Math.max(...path.map((b) => b.high)),
    low = Math.min(...path.map((b) => b.low));
  return {
    status: "observed",
    prior: previous.close,
    open,
    firstPrice: early.close,
    price: last.close,
    gap: open / previous.close - 1,
    change: last.close / previous.close - 1,
    fromOpen: last.close / open - 1,
    firstMove: early.close / open - 1,
    secondMove: last.close / early.close - 1,
    offHigh: last.close / high - 1,
    lowVsOpen: low / open - 1,
    onePrice: high === low,
    amountCny: path.every((b) => b.amount !== undefined)
      ? path.reduce((v, b) => v + b.amount!, 0)
      : null,
  } as const;
}

type Result = Stock & { usedId?: string; degraded?: boolean } & (
    | ReturnType<typeof describeTape>
    | { status: "unavailable" | "misaligned" | "stopped" | "unknown_equity"; reason?: string }
  );
function summarize(rows: Result[]) {
  const seen = rows.filter((r) => r.status === "observed");
  const damaged = seen.filter((r) => r.firstMove < 0);
  return {
    planned: rows.length,
    observed: seen.length,
    missing: rows.length - seen.length,
    gap: median(seen.map((r) => r.gap)),
    change: median(seen.map((r) => r.change)),
    fromOpen: median(seen.map((r) => r.fromOpen)),
    abovePrior: seen.filter((r) => r.change > 0).length,
    aboveOpen: seen.filter((r) => r.fromOpen > 0).length,
    secondUp: seen.filter((r) => r.secondMove > 0).length,
    secondDown: seen.filter((r) => r.secondMove < 0).length,
    secondMedian: median(seen.map((r) => r.secondMove)),
    stillUnderwater: damaged.filter((r) => r.fromOpen < 0).length,
    bouncedBelowOpen: damaged.filter((r) => r.fromOpen < 0 && r.secondMove > 0).length,
    positiveButFading: seen.filter((r) => r.change > 0 && r.fromOpen < 0).length,
    underwaterFirst: damaged.length,
    reclaimedOpen: damaged.filter((r) => r.fromOpen >= 0).length,
    newlyUnderwater: seen.filter((r) => r.firstMove >= 0 && r.fromOpen < 0).length,
    onePrice: seen.filter((r) => r.onePrice).length,
  };
}

export function participationTool(db: Db) {
  return defineTool({
    name: "review_participation",
    label: "Fixed-sample participation review",
    timeoutMs: 40000,
    description:
      "CN intraday or close review using completed 5m bars. Separate overnight pricing from later entrants, count recoveries vs new failures in a fixed basket or a small prior-day sample. Not whole-market or auction data. Fractions. Do not repeat to fish for winners.",
    parameters,
    execute: async ({ date: input, first, until: requested, symbols, perGroup }, { signal }) => {
      const now = Date.now(),
        date = input ?? shanghaiDay(now);
      const days = sessionsThrough(date, 3);
      const meta = { date, source, first, asOf: new Date(now).toISOString() };
      if (days.at(-1) !== date || days.length !== 3)
        return researchResult({ ...meta, status: "non_trading_day" });
      const last = slots.findLast((t) => Date.parse(`${date}T${t}:00+08:00`) <= now);
      if (!last || (requested && requested > last))
        return researchResult({ ...meta, status: "not_ready", last });
      const until = requested ?? last;
      if (first >= until)
        return researchResult({
          ...meta,
          until,
          status: requested ? "invalid_window" : "not_ready",
        });
      const { stocks, ...selection } = await selectSample(db, days, now, perGroup, symbols);
      const rows: Result[] = [];
      const client = resolveOverviewDatasourceClient();
      let stopped = false;
      for (const stock of stocks) {
        signal?.throwIfAborted();
        if (stock.name === null) {
          rows.push({ ...stock, status: "unknown_equity" });
          continue;
        }
        if (stopped || Date.now() - now > 29000) {
          rows.push({ ...stock, status: "stopped" });
          continue;
        }
        if (rows.length) await pause(800 + Math.floor(Math.random() * 301), undefined, { signal });
        try {
          const response = await client.run(
            source,
            { symbol: stock.symbol, interval: "5m", from: days[1], to: date, limit: 100 },
            { timeoutMs: 5000, signal },
          );
          signal?.throwIfAborted();
          const tape = MinuteBarsDataSchema.parse(response.data);
          if (tape.symbol !== stock.symbol || tape.interval !== "5m")
            rows.push({ ...stock, status: "misaligned" });
          else
            rows.push({
              ...stock,
              usedId: response.usedId,
              degraded: response.degraded,
              ...describeTape(stock, tape.bars, days, first, until),
            });
        } catch (error) {
          signal?.throwIfAborted();
          const issue = error instanceof DatasourceError ? error : null;
          stopped =
            !!issue &&
            ([403, 429, 501].includes(issue.httpStatus ?? 0) ||
              ["rate_limited", "upstream_blocked", "host_blocked", "blocked_endpoint"].includes(
                issue.code,
              ));
          rows.push({ ...stock, status: "unavailable", reason: issue?.code ?? "invalid_feed" });
        }
      }
      const summary = summarize(rows);
      const groups = Array.from(new Set(rows.map((r) => r.group)), (group) => ({
        group,
        ...summarize(rows.filter((r) => r.group === group)),
      }));
      const status = !summary.observed
        ? "unavailable"
        : summary.missing
          ? "partial"
          : "sample_only";
      return researchResult(
        {
          ...meta,
          ...selection,
          until,
          priorSession: days[1],
          status,
          summary,
          groups,
          rows,
          basis:
            "SH/SZ first 5m open, prior 15:00 close, completed checkpoints. Not auction prints, fills or flows. Defaults: non-ST D-1 returns >=5%, <=-5%, abs<2%, ranked by D-1 volume × D-2 close. Local daily rows ingested before D 09:30; current metadata, retrospective. Not market breadth.",
        },
        rows.length
          ? evidenceTable(
              source,
              `${date} ${first}`,
              `${date} ${until}`,
              rows.length,
              summary.observed,
              [
                { label: "symbol", format: "symbol" },
                { label: "name", format: "text" },
                { label: "priorReturn", format: "percent" },
                { label: "openingMove", format: "percent" },
                { label: "firstFromOpen", format: "percent" },
                { label: "lastFromOpen", format: "percent" },
                { label: "secondMove", format: "percent" },
                { label: "change", format: "percent" },
                { label: "offHigh", format: "percent" },
              ],
              rows.map((r) => [
                r.symbol,
                r.name,
                r.priorReturn,
                ...(r.status === "observed"
                  ? [r.gap, r.firstMove, r.fromOpen, r.secondMove, r.change, r.offHigh]
                  : [null, null, null, null, null, null]),
              ]),
            )
          : undefined,
      );
    },
  });
}
