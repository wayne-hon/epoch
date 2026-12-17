import { defineTool, type JsonValue } from "@epoch/agent";
import { computeConfigHash, type Db } from "@epoch/db";
import {
  type RelayBar,
  type RelayConfig,
  type RelayStock,
  relayCandidates,
  relayGroup,
  type relayGroups,
  relayMinCoverage,
} from "@epoch/quant";
import { z } from "zod";
import { readRelayTape, relayDates, relayWindow } from "./relay-tape";
import { evidenceTable, median, researchResult } from "./short-term";

type Tape = ReadonlyMap<string, RelayBar>;
type Observation = { gap: number; move: number; change: number };

function describe(members: number, rows: Observation[], minimum: number, usable: boolean) {
  const n = rows.length;
  const valid = usable && n >= minimum && n >= members * relayMinCoverage;
  return {
    members,
    observed: n,
    valid,
    gap: valid ? median(rows.map((r) => r.gap)) : null,
    move: valid ? median(rows.map((r) => r.move)) : null,
    positive: valid ? rows.filter((r) => r.move > 0).length / n : null,
    fading: valid ? rows.filter((r) => r.change > 0 && r.move < 0).length / n : null,
    heavyLoss: valid ? rows.filter((r) => r.move <= -0.05 + 1e-10).length / n : null,
  };
}

export function observeEnvironment(
  date: string,
  universe: RelayStock[],
  base: Tape,
  prior: Tape,
  current: Tape,
  timing: RelayConfig["timing"],
  minimum: number,
) {
  const { pairs, timely, available, coverageOk } = relayCandidates(
    date,
    universe,
    base,
    prior,
    timing,
  );
  const groups = {
    strong: [] as Observation[],
    weak: [] as Observation[],
    flat: [] as Observation[],
  };
  const counts = { strong: 0, weak: 0, flat: 0 };
  let traded = 0,
    advancing = 0;
  for (const { symbol } of available) {
    const yesterday = prior.get(symbol)!.close;
    const group = relayGroup(yesterday / base.get(symbol)!.close - 1);
    if (group) counts[group]++;
    const b = current.get(symbol);
    if (!b || !(b.open > 0 && b.close > 0 && b.volume > 0)) continue;
    traded++;
    if (b.close > yesterday) advancing++;
    if (group)
      groups[group].push({
        gap: b.open / yesterday - 1,
        move: b.close / b.open - 1,
        change: b.close / yesterday - 1,
      });
  }
  const usable = coverageOk && traded >= available.length * relayMinCoverage;
  const cohort = (group: (typeof relayGroups)[number]) =>
    describe(counts[group], groups[group], minimum, usable);
  const strong = cohort("strong"),
    weak = cohort("weak"),
    flat = cohort("flat");
  const reason = !coverageOk
    ? "signal_coverage"
    : !usable
      ? "outcome_coverage"
      : !strong.valid || !weak.valid || !flat.valid
        ? "thin_cohort"
        : null;
  return {
    date,
    pairs,
    timely,
    eligible: available.length,
    traded,
    reason,
    breadth: usable ? advancing / traded : null,
    strong,
    weak,
    flat,
    strongSpread: reason ? null : strong.move! - flat.move!,
    weakSpread: reason ? null : weak.move! - flat.move!,
  };
}
type Day = ReturnType<typeof observeEnvironment>;
function windowStats(days: Day[]) {
  const paired = days.filter((d) => !d.reason);
  const stats = (key: (typeof relayGroups)[number]) => ({
    gap: median(paired.map((d) => d[key].gap!)),
    move: median(paired.map((d) => d[key].move!)),
    positive: median(paired.map((d) => d[key].positive!)),
    heavyLoss: median(paired.map((d) => d[key].heavyLoss!)),
    fading: median(paired.map((d) => d[key].fading!)),
  });
  return {
    from: days[0]!.date,
    to: days.at(-1)!.date,
    paired: paired.length,
    missing: days.filter((d) => d.reason).map((d) => ({ date: d.date, reason: d.reason })),
    breadth: median(paired.map((d) => d.breadth!)),
    strong: stats("strong"),
    weak: stats("weak"),
    flat: stats("flat"),
    strongSpread: median(paired.map((d) => d.strongSpread!)),
    weakSpread: median(paired.map((d) => d.weakSpread!)),
    strongAhead: paired.length ? paired.filter((d) => d.strongSpread! > 0).length : null,
    weakAhead: paired.length ? paired.filter((d) => d.weakSpread! > 0).length : null,
  };
}

export function environmentTool(db: Db) {
  return defineTool({
    name: "review_market_regime",
    label: "Short-term market environment",
    timeoutMs: 20000,
    description:
      "Review two adjacent equal windows of closed SH/SZ sessions. All prior strong/weak/flat names, not just activity leaders. Separate overnight gap from open-to-close feedback and downside. Local daily prices only, no fills, flows, forecasts or PIT proof. Never tune dates for a preferred regime.",
    parameters: z.strictObject({
      ...relayWindow,
      window: z.number().int().min(3).max(15).default(5).describe("Sessions per window"),
      minMembers: z
        .number()
        .int()
        .min(5)
        .max(100)
        .default(10)
        .describe("Minimum observed names per group per day"),
    }),
    execute: async ({ end, window, timing, minMembers }, { signal }) => {
      const now = Date.now();
      const dates = relayDates(end, now, window * 2);
      if (!dates) return researchResult({ status: "invalid_window", end });
      const { days, coverage, dataHash } = await readRelayTape(
        db,
        dates,
        now,
        signal,
        (d, u, a, b, c) => observeEnvironment(d, u, a, b, c, timing, minMembers),
      );
      const previous = windowStats(days.slice(0, window)),
        recent = windowStats(days.slice(window));
      const paired = previous.paired + recent.paired;
      const complete = paired === days.length;
      const config = {
        version: "regime-v1",
        timing,
        end: recent.to,
        window,
        minMembers,
        minCoverage: relayMinCoverage,
      };
      const payload = {
        status: complete
          ? "observed"
          : previous.paired && recent.paired
            ? "partial"
            : "insufficient_data",
        config,
        coverage,
        configHash: computeConfigHash(config),
        dataHash,
        pointInTime: false,
        previous,
        recent,
        latest: days.at(-1),
        shift: complete
          ? {
              strongSpread: recent.strongSpread! - previous.strongSpread!,
              weakSpread: recent.weakSpread! - previous.weakSpread!,
              breadth: recent.breadth! - previous.breadth!,
            }
          : null,
        basis:
          "All eligible prior >=5%, <=-5%, abs<2% groups. Spreads = daily median open-to-close move minus flat median. Window statistics are medians over paired dates only; no shift if incomplete. Fading = above prior close but below open. Heavy loss = open-to-close <=-5%. Current non-ST universe, unverified adjustments. Price observations only; not executable returns or evidence of cash flows.",
      };
      const report = evidenceTable(
        `regime-v1 · ${timing} · non-PIT`,
        previous.from,
        recent.to,
        days.length,
        paired,
        [
          { label: "sessionDate", format: "text" },
          { label: "coveragePair", format: "text" },
          { label: "groupCoverage", format: "text" },
          { label: "breadth", format: "share" },
          { label: "strongGap", format: "percent" },
          { label: "strongMove", format: "percent" },
          { label: "weakMove", format: "percent" },
          { label: "flatMove", format: "percent" },
          { label: "strongVsFlat", format: "percent" },
          { label: "weakVsFlat", format: "percent" },
          { label: "strongFade", format: "share" },
          { label: "strongLoss", format: "share" },
        ],
        days.map((d) => [
          d.date,
          `${d.traded}/${d.eligible}`,
          [d.strong, d.weak, d.flat].map((g) => `${g.observed}/${g.members}`).join(" · "),
          d.breadth,
          d.strong.gap,
          d.strong.move,
          d.weak.move,
          d.flat.move,
          d.strongSpread,
          d.weakSpread,
          d.strong.fading,
          d.strong.heavyLoss,
        ]),
      );
      report.incompleteWindows = !complete;
      report.blocks.unshift({
        kind: "table",
        total: 2,
        matched: Number(previous.paired === window) + Number(recent.paired === window),
        eligible: Number(previous.paired === window) + Number(recent.paired === window),
        columns: [
          { label: "sessionDate", format: "text" },
          { label: "matchedSessions", format: "text" },
          { label: "strongVsFlat", format: "percent" },
          { label: "weakVsFlat", format: "percent" },
          { label: "strongFade", format: "share" },
          { label: "strongLoss", format: "share" },
        ],
        rows: [previous, recent].map((p) => [
          `${p.from} → ${p.to}`,
          `${p.paired}/${window}`,
          p.strongSpread,
          p.weakSpread,
          p.strong.fading,
          p.strong.heavyLoss,
        ]),
      });
      return {
        content: JSON.stringify(payload),
        details: { ...payload, days, report } as unknown as JsonValue,
      };
    },
  });
}
