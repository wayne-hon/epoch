import type { Report } from "@epoch/agent/report";
import type { InstrumentSummary } from "@epoch/core";
import { z } from "zod";

export const filters = z.object({
  market: z.enum(["cn", "hk", "us", "crypto"]).default("cn"),
  sector: z.string().trim().min(1).max(80).optional(),
  minVolume: z.number().nonnegative().default(0),
  minChange: z.number().optional().describe("Fraction: 0.03 is 3%"),
  maxChange: z.number().optional(),
  rank: z.enum(["gainers", "losers", "volume"]).default("gainers"),
  limit: z.number().int().min(1).max(30).default(10),
});
type Snapshot = Pick<
  InstrumentSummary,
  "symbol" | "name" | "sector" | "currency" | "assetClass" | "quote"
>;
const zones = { cn: "Asia/Shanghai", hk: "Asia/Hong_Kong", us: "America/New_York", crypto: "UTC" };

export function screen(snapshots: readonly Snapshot[], query: z.infer<typeof filters>) {
  const { market, sector, minVolume, minChange, maxChange, rank, limit } = query;
  if (minChange !== undefined && maxChange !== undefined && minChange > maxChange)
    throw new Error("minChange exceeds maxChange");
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zones[market],
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const universe = snapshots.filter((item) => item.assetClass !== "index");
  const valid = universe.flatMap(({ symbol, name, sector, currency, quote: q }) => {
    const stamp = Date.parse(q.updatedAt);
    if (
      ![stamp, q.volume, q.price, q.changePercent, q.previousClose].every(Number.isFinite) ||
      q.price <= 0 ||
      q.previousClose <= 0 ||
      q.volume <= 0
    )
      return [];
    return [
      {
        symbol,
        name,
        sector,
        currency,
        price: q.price,
        change: q.changePercent,
        volume: q.volume,
        time: new Date(stamp).toISOString(),
        date: day.format(stamp),
      },
    ];
  });
  let date = "";
  for (const row of valid) if (row.date > date) date = row.date;
  const eligible = valid.filter((row) => row.date === date);
  const matched = eligible.filter(
    (row) =>
      (!sector || row.sector?.toLowerCase().includes(sector.toLowerCase())) &&
      row.volume >= minVolume &&
      row.change >= (minChange ?? -Infinity) &&
      row.change <= (maxChange ?? Infinity),
  );
  matched.sort(
    (a, b) =>
      (rank === "volume"
        ? b.volume - a.volume
        : rank === "losers"
          ? a.change - b.change
          : b.change - a.change) || a.symbol.localeCompare(b.symbol),
  );
  const rows = matched.slice(0, limit);
  const counts = { total: universe.length, eligible: eligible.length, matched: matched.length };
  const report: Report = {
    version: 1,
    source: `${market.toUpperCase()} · getSummaries · ${zones[market]}`,
    from: date,
    to: date,
    blocks: [
      {
        kind: "table",
        ...counts,
        columns: [
          { label: "symbol", format: "symbol" },
          { label: "name", format: "text" },
          { label: "change", format: "percent" },
          { label: "price", format: "number" },
          { label: "currency", format: "text" },
          { label: "volume", format: "number" },
          { label: "sector", format: "text" },
          { label: "UTC", format: "text" },
        ],
        rows: rows.map((row) => [
          row.symbol,
          row.name,
          row.change,
          row.price,
          row.currency,
          row.volume,
          row.sector,
          row.time,
        ]),
      },
    ],
  };
  return {
    content: JSON.stringify({ source: report.source, date, query, ...counts, rows }),
    details: { report, query: { ...query } },
  };
}
