import { defineTool } from "@epoch/agent";
import { factorOptions, type Report, type ReportTable } from "@epoch/agent/report";
import { maxDrawdown, mean } from "@epoch/core";
import { type DailyWindow, type Db, dailyWindows } from "@epoch/db";
import type { z } from "zod";
import type { TtlCache } from "../lib/cache";
import { filters } from "./screen";

export const discoveryQuery = factorOptions.extend({ market: filters.shape.market });
type Query = z.infer<typeof discoveryQuery>;
const DAY = 86400000;
const iso = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** Compare like dates, not merely the last N observations of suspended instruments. */
export function factorSnapshot(windows: DailyWindow[]) {
  const excluded = { short: 0, invalid: 0, stale: 0, misaligned: 0 };
  const valid = [];
  let latest = -Infinity;
  for (const { bars, symbol, name, sector } of windows) {
    const days = bars.map(([time]) => Math.floor(time / DAY));
    if (
      bars.some(
        ([time, close, volume], index) =>
          !Number.isFinite(time) ||
          Math.abs(time) > 8.63e15 ||
          !(close > 0 && volume > 0) ||
          !Number.isFinite(close) ||
          !Number.isFinite(volume) ||
          (index > 0 && days[index]! <= days[index - 1]!),
      )
    ) {
      excluded.invalid++;
      continue;
    }
    if (bars.length !== 21) {
      excluded.short++;
      continue;
    }
    latest = Math.max(latest, days[20]!);
    valid.push({ days, bars, symbol, name, sector });
  }
  // A minority calendar (e.g. a missing session) must not silently shift the baseline.
  const calendars = new Map<string, typeof valid>();
  for (const entry of valid) {
    if (entry.days[20] !== latest) {
      excluded.stale++;
      continue;
    }
    const key = entry.days.join(",");
    const group = calendars.get(key) ?? [];
    group.push(entry);
    calendars.set(key, group);
  }
  const groups = [...calendars.values()].sort((a, b) => b.length - a.length);
  const tied = groups.length > 1 && groups[0]?.length === groups[1]?.length;
  const aligned = tied ? [] : (groups[0] ?? []);
  excluded.misaligned = valid.length - excluded.stale - aligned.length;
  const factors = aligned.map(({ symbol, name, sector, bars }) => {
    const prices = bars.map((bar) => bar[1]);
    const last = prices[20]!;
    const volumeRatio = bars[20]![2] / mean(bars.slice(0, 20).map((bar) => bar[2]));
    return {
      symbol,
      name,
      sector,
      change: last / prices[19]! - 1,
      return5: last / prices[15]! - 1,
      return20: last / prices[0]! - 1,
      volumeRatio,
      maGap: last / mean(prices.slice(1)) - 1,
      breakoutGap: last / Math.max(...prices.slice(0, 20)) - 1,
      drawdown: maxDrawdown(prices),
    };
  });
  const baseline = factors.length > 1 ? median(factors.map((item) => item.return20)) : null;
  const rows = factors.map((row) => ({
    ...row,
    relative: baseline === null ? null : row.return20 - baseline,
  }));
  return {
    total: windows.length,
    eligible: rows.length,
    excluded,
    tied,
    from: aligned[0] ? iso(aligned[0].days[0]!) : "",
    to: Number.isFinite(latest) ? iso(latest) : "",
    baseline,
    rows,
  };
}

const columns: ReportTable["columns"] = [
  { label: "symbol", format: "symbol" },
  { label: "name", format: "text" },
  { label: "volumeRatio", format: "multiple" },
  { label: "change", format: "percent" },
  { label: "return5", format: "percent" },
  { label: "return20", format: "percent" },
  { label: "relative", format: "points" },
  { label: "maGap", format: "percent" },
  { label: "breakoutGap", format: "percent" },
  { label: "drawdown", format: "percent" },
  { label: "sector", format: "text" },
];
export function discover(snapshot: ReturnType<typeof factorSnapshot>, query: Query) {
  const { rows: universe, ...coverage } = snapshot;
  const matches = universe.filter(
    (row) =>
      (!query.sector || row.sector?.toLowerCase().includes(query.sector.toLowerCase())) &&
      row.volumeRatio >= (query.minVolumeRatio ?? 0) &&
      row.return20 + 1e-12 >= (query.minReturn ?? -Infinity) &&
      -row.drawdown <= (query.maxLoss ?? 1) + 1e-12 &&
      (!query.aboveAverage || row.maGap > 0) &&
      (!query.breakout || row.breakoutGap > 0) &&
      (!query.risingToday || row.change > 0),
  );
  const metric = {
    relative: "return20",
    volume: "volumeRatio",
    breakout: "breakoutGap",
    resilience: "drawdown",
  } as const;
  const key = metric[query.rank];
  matches.sort((a, b) => b[key] - a[key] || a.symbol.localeCompare(b.symbol));
  const rows = matches.slice(0, query.limit);
  // Sector evidence is computed before top-N truncation, not from the displayed winners.
  const sectors = new Map<string, typeof universe>();
  for (const row of universe) {
    if (!row.sector) continue;
    const members = sectors.get(row.sector) ?? [];
    members.push(row);
    sectors.set(row.sector, members);
  }
  const qualified = new Set(matches.map((row) => row.symbol));
  const industries = [...sectors]
    .filter(([, members]) => members.length >= 3)
    .map(([sector, members]) => ({
      sector,
      size: members.length,
      hits: members.filter((row) => qualified.has(row.symbol)).length,
      breadth: members.filter((row) => row.change > 0).length / members.length,
      median20: median(members.map((row) => row.return20)),
    }))
    .filter((group) => group.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.median20 - a.median20 || a.sector.localeCompare(b.sector));
  const groups = industries.slice(0, 6);
  const report: Report = {
    version: 1,
    comparison: {
      filters: query,
      baseline: coverage.baseline,
      tied: coverage.tied,
      excluded: coverage.excluded,
    },
    source: `${query.market.toUpperCase()} · 1D · discover_market`,
    from: coverage.from,
    to: coverage.to,
    blocks: [
      {
        kind: "table",
        topic: "candidates",
        total: coverage.total,
        eligible: coverage.eligible,
        matched: matches.length,
        columns,
        rows: rows.map((row) => columns.map((c) => row[c.label as keyof typeof row])),
      },
    ],
  };
  if (groups.length)
    report.blocks.push({
      kind: "table",
      topic: "industries",
      total: sectors.size,
      eligible: [...sectors.values()].filter((group) => group.length >= 3).length,
      matched: industries.length,
      columns: [
        { label: "sector", format: "text" },
        { label: "size", format: "number" },
        { label: "hits", format: "number" },
        { label: "breadth", format: "share" },
        { label: "median20", format: "percent" },
      ],
      rows: groups.map((g) => [g.sector, g.size, g.hits, g.breadth, g.median20]),
    });
  const evidence = { ...coverage, query: { ...query }, matched: matches.length };
  return {
    content: JSON.stringify({
      ...evidence,
      rows,
      groups,
      source:
        "Stored daily closes, not live or PIT. relative = return20 minus eligible median. Groups require 3 aligned members. Ratios are fractions except volumeRatio (multiple).",
    }),
    details: { report, discovery: evidence },
  };
}

export function discoveryTool(db: Db, cache: TtlCache) {
  return defineTool({
    name: "discover_market",
    label: "Multi-factor discovery",
    description:
      "Discover strength, abnormal volume, breakouts, drawdown and sector breadth from aligned stored daily closes (equities or crypto). Rank by 20-session relative strength, volume multiple, distance above prior closing high, or smallest loss. Filters combine with AND. Cite dates, exclusions and counterevidence, never imply live coverage.",
    parameters: discoveryQuery,
    execute: async (query, ctx) => {
      ctx.signal?.throwIfAborted();
      ctx.onUpdate({ content: "Loading daily windows" });
      const data = await cache.wrap(`market:discovery:${query.market}`, 30000, async () =>
        factorSnapshot(await dailyWindows(db, query.market, 21)),
      );
      ctx.signal?.throwIfAborted();
      ctx.onUpdate({ content: `${data.eligible}/${data.total} aligned` });
      return discover(data, query);
    },
  });
}
