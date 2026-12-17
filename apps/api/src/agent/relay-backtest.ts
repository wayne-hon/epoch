import { defineTool, type JsonValue } from "@epoch/agent";
import type { Report } from "@epoch/agent/report";
import { computeConfigHash, type Db } from "@epoch/db";
import { type RelayBar, relayDay, replayRelay, resolveCosts } from "@epoch/quant";
import { z } from "zod";
import { readRelayTape, relayDates, relayWindow } from "./relay-tape";
import { researchResult } from "./short-term";

const parameters = z.strictObject({
  ...relayWindow,
  sessions: z
    .number()
    .int()
    .min(24)
    .max(120)
    .default(60)
    .describe("Evaluation sessions; final third held out, no parameter search"),
  hold: z
    .number()
    .int()
    .min(1)
    .max(3)
    .default(1)
    .describe("Sessions between entry open and first possible exit open"),
  perGroup: z
    .number()
    .int()
    .min(1)
    .max(3)
    .default(3)
    .describe("Fixed number of prior activity leaders per group"),
  capital: z
    .number()
    .min(10000)
    .max(10000000)
    .default(100000)
    .describe("CNY per independent account"),
  slippageBps: z
    .number()
    .min(0)
    .max(100)
    .default(5)
    .describe("Each side; also stress tested at +10 bps per side"),
  participationCap: z
    .number()
    .min(0.0001)
    .max(0.01)
    .default(0.001)
    .describe("Each side capped as fraction of previous volume, not auction liquidity"),
});
type Input = z.infer<typeof parameters>;

async function loadTape(db: Db, dates: string[], config: Input, now: number, signal?: AbortSignal) {
  const watch = new Set<string>();
  const result = await readRelayTape(
    db,
    dates,
    now,
    signal,
    (date, universe, base, prior, current) => {
      const bars = new Map<string, RelayBar>();
      const day = relayDay(date, universe, base, prior, bars, config);
      for (const pick of day.picks) watch.add(pick.symbol);
      for (const symbol of watch) {
        const bar = current.get(symbol);
        if (bar) bars.set(symbol, bar);
      }
      return day;
    },
  );
  const { days } = result;
  return {
    ...result,
    coverage: {
      ...result.coverage,
      pairRows: days.reduce((n, d) => n + d.pairs, 0),
      timelyPairRows: days.reduce((n, d) => n + d.timely, 0),
    },
  };
}

type Replay = ReturnType<typeof replayRelay>;
function reportFor(early: Replay, holdout: Replay, mode: Input["timing"]): Report {
  const rows = [early, holdout].flatMap((part, i) =>
    part.summary.groups.map((g) => [
      i ? "holdout" : "early",
      g.group,
      g.filledDays,
      g.closed,
      g.gross,
      g.net,
      g.stressNet,
      g.drawdown,
      g.winRate,
      Object.values(g.rejected).reduce((a, b) => a + b, 0),
      Object.values(g.delays).reduce((a, b) => a + b, 0),
      g.worst?.symbol ?? null,
      g.worst?.net ?? null,
      g.open,
    ]),
  );
  const edgeRows = [early, holdout].map((part, i) => [
    i ? "holdout" : "early",
    part.summary.matched,
    part.summary.scheduled,
    part.summary.strongMinusFlat,
    part.summary.weakMinusFlat,
    part.summary.strongSensitivity?.excludingBest ?? null,
    part.summary.weakSensitivity?.excludingBest ?? null,
    part.summary.strongSensitivity?.bestDate ?? null,
  ]);
  return {
    version: 1,
    source: `relay-v1 · ${mode} · non-PIT`,
    from: early.summary.from!,
    to: holdout.summary.to!,
    notice:
      "仅日线回顾，非真实竞价或队列成交；当时可知时点覆盖不足会拒绝样本。当前静态标的资料、幸存者偏差、复权和停牌复原仍有限。留出期是一次探索，不是收益保证。",
    blocks: [
      {
        kind: "table",
        total: edgeRows.length,
        matched: edgeRows.length,
        eligible: edgeRows.length,
        columns: [
          { label: "segment", format: "text" },
          { label: "matchedSessions", format: "number" },
          { label: "scheduledSessions", format: "number" },
          { label: "strongVsFlat", format: "percent" },
          { label: "weakVsFlat", format: "percent" },
          { label: "strongExBest", format: "percent" },
          { label: "weakExBest", format: "percent" },
          { label: "bestStrongDay", format: "text" },
        ],
        rows: edgeRows,
      },
      {
        kind: "table",
        total: rows.length,
        matched: rows.length,
        eligible: rows.length,
        columns: [
          { label: "segment", format: "text" },
          { label: "cohort", format: "text" },
          { label: "filledDays", format: "number" },
          { label: "closedTrades", format: "number" },
          { label: "gross", format: "percent" },
          { label: "net", format: "percent" },
          { label: "stressNet", format: "percent" },
          { label: "maxDD", format: "percent" },
          { label: "winRate", format: "share" },
          { label: "blockedEntries", format: "number" },
          { label: "delayedExits", format: "number" },
          { label: "worstSymbol", format: "symbol" },
          { label: "worstLoss", format: "percent" },
          { label: "pending", format: "number" },
        ],
        rows,
      },
      ...holdout.curves.flatMap((curve, i) => {
        const metrics = holdout.summary.groups[i]!;
        return metrics.filledDays
          ? [
              {
                kind: "series" as const,
                label: `relay.${metrics.group}`,
                values: curve.map((v) => Number(v.toFixed(2))),
              },
            ]
          : [];
      }),
    ],
  };
}

export function relayBacktestTool(db: Db) {
  return defineTool({
    name: "backtest_relay",
    label: "A-share relay backtest",
    timeoutMs: 35000,
    description:
      "Proactively test CN prior strength continuation or weakness reversal vs active flat stocks. Local daily bars only. One read-only run compares all three groups, chronological holdout and cost stress. Not arbitrary rules, theme, auction or intraday signals. No PIT proof. Do not optimize on holdout. Returns fractions.",
    parameters,
    execute: async (input, { signal }) => {
      const now = Date.now();
      const dates = relayDates(input.end, now, input.sessions);
      if (!dates)
        return researchResult({
          status: "invalid_window",
          reason:
            "Use a completed Shanghai trading day within supported calendar coverage, including two warmup sessions.",
        });
      const config = {
        ...input,
        end: dates.at(-1)!,
        engine: "relay-v1",
        costs: resolveCosts({
          slippageBps: input.slippageBps,
          participationCap: input.participationCap,
          impactCoefficient: 0,
        }),
      };
      const { days, coverage, dataHash } = await loadTape(db, dates, config, now, signal);
      const split = Math.floor((days.length * 2) / 3);
      const early = replayRelay(days.slice(0, split), config),
        holdout = replayRelay(days.slice(split), config);
      const incomplete = [early, holdout].some(
        (r) =>
          r.summary.groups.some(
            (g) =>
              !g.closed ||
              g.open ||
              g.stressOpen ||
              g.staleMarks ||
              g.rejected.missing ||
              g.rejected.metadata ||
              g.delays.missing ||
              g.delays.late ||
              g.delays.capacity,
          ) || r.summary.matched < r.summary.scheduled,
      );
      const status = [early, holdout].some(
        (r) => !r.summary.matched || r.summary.groups.every((g) => !g.filledDays),
      )
        ? "insufficient_data"
        : incomplete
          ? "partial"
          : "exploratory";
      const payload = {
        status,
        pointInTime: false,
        config,
        configHash: computeConfigHash(config),
        dataHash,
        coverage,
        early: early.summary,
        holdout: holdout.summary,
        basis:
          "Current SH/SZ non-ST universe and limits, local 1d not verified for corporate actions or delistings. Prior returns >=5%, <=-5%, abs<2%, ranked by prior shares × preceding close. Require >=90% paired coverage and full groups. Fixed equal cash slots, open proxy, no queue or exit depth model. Stress +10bp per side. Unclosed positions marked not liquidated. Independent periods; holdout is not proof, especially after reuse. Never treat missing trades as a zero return or as live performance.",
      };
      return {
        content: JSON.stringify(payload),
        details: {
          ...payload,
          selections: { early: early.selections, holdout: holdout.selections },
          accounts: { early: early.accounts, holdout: holdout.accounts },
          dates: days.map((d) => d.date),
          report: reportFor(early, holdout, input.timing),
        } as unknown as JsonValue,
      };
    },
  });
}
