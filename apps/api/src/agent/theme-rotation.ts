import type { Report } from "@epoch/agent/report";
import { evidenceTable } from "./short-term";

type Member = {
  symbol: string;
  history: { date: string; ret: number | null; activity: number | null }[];
};

/** Same names and equal windows. A rising share may just mean that the rest shrank. */
export function themeRotation(members: Member[], expected: number) {
  const dates = members[0]?.history.map((h) => h.date) ?? [];
  const invalid = members.filter(
    (m) =>
      m.history.length !== 5 ||
      m.history.some(
        (h, i) => h.date !== dates[i] || h.ret === null || !h.activity || h.activity <= 0,
      ),
  );
  if (expected < 3 || members.length !== expected || invalid.length || new Set(dates).size !== 5)
    return {
      status: "insufficient_history",
      expected,
      complete: members.length - invalid.length,
      invalid: invalid.map((r) => r.symbol),
      rows: [],
    } as const;
  function period(start: number) {
    const items = members.map((m) => {
      const bars = m.history.slice(start, start + 2);
      return {
        symbol: m.symbol,
        activity: bars.reduce((v, h) => v + h.activity!, 0),
        change: bars.reduce((v, h) => v * (1 + h.ret!), 1) - 1,
      };
    });
    const total = items.reduce((v, r) => v + r.activity, 0);
    const peak = Math.max(...items.map((r) => r.activity));
    const top = items.filter((r) => r.activity === peak);
    return {
      items,
      summary: {
        from: dates[start],
        to: dates[start + 1],
        total,
        advancing: items.filter((r) => r.change > 1e-10).length,
        top: top.length === 1 ? top[0]!.symbol : null,
        topShare: peak / total,
      },
    };
  }
  const a = period(0),
    b = period(3);
  const rows = b.items
    .map((r, i) => {
      const old = a.items[i]!;
      const before = old.activity / a.summary.total,
        after = r.activity / b.summary.total;
      return {
        symbol: r.symbol,
        before,
        after,
        shift: after - before,
        activityChange: r.activity / old.activity - 1,
        priceChange: r.change,
      };
    })
    .sort((x, y) => y.shift - x.shift || x.symbol.localeCompare(y.symbol));
  const changed = a.summary.top && b.summary.top ? a.summary.top !== b.summary.top : null;
  const gaining = rows.filter(
    (r) => r.shift > 1e-10 && r.activityChange > 1e-10 && r.priceChange > 1e-10,
  );
  return {
    status: "observed",
    expected,
    previous: a.summary,
    recent: b.summary,
    changed,
    basketActivityChange: b.summary.total / a.summary.total - 1,
    risingTogether: gaining.length,
    rows,
    basis:
      "Fixed supplied sample only. Sum of daily shares × prior close, first two vs last two of the prior five sessions. Top means largest proxy, not leadership. A relative share increase can coexist with a decline in activity. Not net flows, identity or PIT.",
  } as const;
}

export function rotationReport(rotation: ReturnType<typeof themeRotation>, leaders?: Report) {
  if (rotation.status !== "observed") return leaders;
  const { rows, previous, recent } = rotation;
  // Keep both ends of the distribution, even for large baskets.
  const displayed = rows.length <= 30 ? rows : [...rows.slice(0, 15), ...rows.slice(-15)];
  const report = evidenceTable(
    "find_theme_leaders · activity",
    previous.from!,
    recent.to!,
    rows.length,
    rows.length,
    [
      { label: "symbol", format: "symbol" },
      { label: "priorWeight", format: "share" },
      { label: "recentWeight", format: "share" },
      { label: "weightShift", format: "points" },
      { label: "activityChange", format: "percent" },
      { label: "recentPrice", format: "percent" },
    ],
    displayed.map((r) => [r.symbol, r.before, r.after, r.shift, r.activityChange, r.priceChange]),
  );
  if (!leaders) return report;
  return { ...leaders, blocks: [...leaders.blocks, ...report.blocks] };
}
