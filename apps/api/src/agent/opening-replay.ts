import { defineTool } from "@epoch/agent";
import { BIYING_TICKS_ARCHIVE_START } from "@epoch/datasource";
import { z } from "zod";
import { resolveOverviewDatasourceClient } from "../services/market";
import {
  closedSessions,
  cnSymbol,
  evidenceTable,
  feedIssue,
  researchResult,
  stopFeed,
} from "./short-term";

const source = "equity.ticks.cn";
const print = z.object({
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/),
  price: z.number().positive(),
  volume: z.number().positive(),
});
const tape = z.object({
  symbol: cnSymbol,
  date: z.iso.date(),
  auction: z.object({ open: print.optional() }),
  rows: z.array(print.extend({ date: z.iso.date(), side: z.enum(["buy", "sell"]).nullable() })),
});
const minute = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) - 570;
const clock = (m: number) => `09:${30 + m}:00`;

// Windows are half-open. A later print cannot repair a stale end mark.
function measure(rows: z.infer<typeof tape>["rows"], start: number, width: number) {
  const end = start + width;
  const sample = rows.filter((t) => minute(t.time) >= start && minute(t.time) < end);
  const covered = new Set(sample.map((t) => minute(t.time))).size;
  let buy = 0,
    sell = 0,
    unknown = 0;
  for (const t of sample) {
    const amount = t.price * t.volume;
    if (t.side === "buy") buy += amount;
    else if (t.side === "sell") sell += amount;
    else unknown += amount;
  }
  const total = buy + sell + unknown;
  const endPrint = sample.at(-1);
  const valid = covered === width && endPrint && Number(endPrint.time.slice(-2)) >= 30;
  const classified = total ? (buy + sell) / total : null;
  return {
    from: clock(start),
    untilExclusive: clock(end),
    covered,
    prints: sample.length,
    buy,
    sell,
    unknown,
    classified,
    pressure:
      valid && classified !== null && classified >= 0.8 ? (buy - sell) / (buy + sell) : null,
    mark: valid ? endPrint.price : null,
    lastTime: endPrint?.time ?? null,
  };
}

function responseToPressure(pressure: number | null, move: number | null, floor: number) {
  if (pressure === null || move === null || Math.abs(pressure) < floor) return null;
  return {
    perTenPoints: (move * 0.1) / pressure,
    pattern:
      pressure > 0
        ? move > 0
          ? "buy_advance"
          : "buy_stalled"
        : move < 0
          ? "sell_decline"
          : "sell_held",
  };
}
function inspect(
  data: z.infer<typeof tape>,
  symbol: string,
  date: string,
  width: number,
  floor: number,
) {
  if (data.symbol !== symbol || data.date !== date || data.rows.some((r) => r.date !== date))
    return { symbol, status: "misaligned" } as const;
  const open = data.auction.open;
  if (!open?.time.startsWith("09:25:")) return { symbol, status: "missing_match" } as const;
  const ticks = data.rows
    .filter((t) => minute(t.time) >= 0 && minute(t.time) < 2 * width)
    .sort((a, b) => a.time.localeCompare(b.time));
  // No trade id: repeated seconds cannot establish which price came last.
  if (ticks.some((row, i) => row.time === ticks[i - 1]?.time))
    return { symbol, status: "ambiguous_seconds" } as const;
  const first = measure(ticks, 0, width),
    second = measure(ticks, width, width);
  const firstFromOpen = first.mark ? first.mark / open.price - 1 : null;
  const lastFromOpen = second.mark ? second.mark / open.price - 1 : null;
  const secondMove = first.mark && second.mark ? second.mark / first.mark - 1 : null;
  return {
    symbol,
    status: first.pressure === null || second.pressure === null ? "partial" : "observed",
    open,
    first,
    second,
    firstFromOpen,
    lastFromOpen,
    secondMove,
    firstResponse: responseToPressure(first.pressure, firstFromOpen, floor),
    secondResponse: responseToPressure(second.pressure, secondMove, floor),
    repaired:
      firstFromOpen !== null && lastFromOpen !== null && firstFromOpen < 0
        ? lastFromOpen >= 0
        : null,
    lostOpen:
      firstFromOpen !== null && lastFromOpen !== null && firstFromOpen >= 0
        ? lastFromOpen < 0
        : null,
  } as const;
}

export function openingReplay() {
  return defineTool({
    name: "replay_opening_pressure",
    label: "Opening pressure replay",
    timeoutMs: 30000,
    description:
      "After close only. Replay one archived SH/SZ session for 1–3 fixed names (one paid tape per name). Compare the opening match to two consecutive windows of classified trade pressure vs price. Not real time, investor identity, net inflows or backtest returns. Never scan a universe or retry refusals.",
    parameters: z.strictObject({
      date: z.iso.date().describe("Completed Shanghai trading date"),
      symbols: z
        .array(
          cnSymbol.refine(
            (s) => /^(?:6\d{5}\.SH|(?:00|30)\d{4}\.SZ)$/.test(s),
            "SH/SZ A-shares only",
          ),
        )
        .min(1)
        .max(3)
        .refine((a) => new Set(a).size === a.length, "Distinct stocks"),
      pressureFloor: z
        .number()
        .min(0.05)
        .max(0.5)
        .default(0.1)
        .describe("Minimum absolute imbalance for signed response, as a fraction"),
      minutes: z
        .number()
        .int()
        .min(3)
        .max(10)
        .default(5)
        .describe("Minutes per window, starting at 09:30 Shanghai"),
    }),
    execute: async ({ date, symbols, minutes, pressureFloor }, { signal }) => {
      const now = Date.now();
      const meta = {
        date,
        source,
        minutes,
        pressureFloor,
        asOf: new Date(now).toISOString(),
        retrospective: true,
        pointInTime: false,
      };
      if (date < BIYING_TICKS_ARCHIVE_START)
        return researchResult({
          ...meta,
          status: "before_archive",
          earliest: BIYING_TICKS_ARCHIVE_START,
        });
      if (!closedSessions(date, now, 1).length)
        return researchResult({ ...meta, status: "not_closed_session" });
      const client = resolveOverviewDatasourceClient();
      const rows = [];
      let halted = false;
      for (const symbol of symbols) {
        signal?.throwIfAborted();
        if (halted) {
          rows.push({ symbol, status: "not_requested" });
          continue;
        }
        try {
          const response = await client.run(source, { symbol, date }, { signal, timeoutMs: 8000 });
          rows.push(inspect(tape.parse(response.data), symbol, date, minutes, pressureFloor));
        } catch (error) {
          signal?.throwIfAborted();
          halted = stopFeed(error);
          rows.push({ symbol, status: "unavailable", failure: feedIssue(error) });
        }
      }
      const observed = rows.filter((r) => r.status === "observed").length;
      const status =
        observed === symbols.length
          ? "observed_sample"
          : rows.some((r) => "first" in r)
            ? "partial"
            : "unavailable";
      const feedFailure = rows.flatMap((r) => ("failure" in r ? [r.failure] : []))[0];
      return researchResult(
        {
          ...meta,
          status,
          observed,
          rows,
          feedFailure,
          basis:
            "Archive, not PIT. Amount ≈ price × shares (CNY). Pressure=(buy-sell)/(buy+sell), requires >=80% classified value, every minute and a final mark within 30s. perTenPoints = window move × 0.1 / signed pressure above floor. Negative means divergence; not price impact, participant identity, causation or executable returns.",
        },
        evidenceTable(
          source,
          `${date} 09:25`,
          `${date} ${clock(minutes * 2)}`,
          symbols.length,
          observed,
          [
            { label: "symbol", format: "symbol" },
            { label: "matchPrice", format: "number" },
            { label: "auctionShares", format: "number" },
            { label: "firstPressure", format: "percent" },
            { label: "firstFromOpen", format: "percent" },
            { label: "firstResponse", format: "percent" },
            { label: "secondPressure", format: "percent" },
            { label: "secondMove", format: "percent" },
            { label: "secondResponse", format: "percent" },
            { label: "lastFromOpen", format: "percent" },
          ],
          rows.map((r) =>
            "first" in r && r.first
              ? [
                  r.symbol,
                  r.open.price,
                  r.open.volume,
                  r.first.pressure,
                  r.firstFromOpen,
                  r.firstResponse?.perTenPoints ?? null,
                  r.second.pressure,
                  r.secondMove,
                  r.secondResponse?.perTenPoints ?? null,
                  r.lastFromOpen,
                ]
              : [r.symbol, null, null, null, null, null, null, null, null, null],
          ),
        ),
      );
    },
  });
}
