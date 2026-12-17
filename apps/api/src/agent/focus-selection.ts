import { type Db, schema } from "@epoch/db";
import { and, inArray, lte } from "drizzle-orm";
import { loadTape } from "./limit-ladder";
import { median, sessionsThrough } from "./short-term";

// Rank unusual responses within the same liquidity controls, not on today's auction outcome.
export async function inspectCandidates(
  db: Db,
  prior: string,
  cutoff: number,
  candidates: { symbol: string; group: string; priorReturn: number }[],
  perGroup: number,
) {
  const days = sessionsThrough(prior, 6);
  const symbols = candidates.map((m) => m.symbol);
  const tape = await loadTape(db, symbols, days, cutoff);
  const i = schema.instrumentIndustries;
  const sectors = new Map(
    (
      await db
        .select({ symbol: i.symbol, sector: i.industry })
        .from(i)
        .where(and(inArray(i.symbol, symbols), lte(i.updatedAt, new Date(cutoff))))
    ).map((row) => [row.symbol, row.sector]),
  );
  const rows = candidates.map((m) => {
    const bars = days.map((d) => tape.get(m.symbol)?.get(d));
    const latest = bars.at(-1),
      first = bars[0];
    const volumes = bars.slice(0, -1).flatMap((b) => b?.volume ?? []);
    const normal = volumes.length >= 3 ? median(volumes) : null;
    const complete = bars.length === 6 && bars.every((b) => b !== undefined);
    const trend = complete && first && latest ? latest.close / first.close - 1 : null;
    const drawdown =
      complete && latest ? latest.close / Math.max(...bars.map((b) => b!.close)) - 1 : null;
    const volume = normal && latest ? latest.volume / normal : null;
    const response = latest ? latest.close / latest.open - 1 : null;
    const sector = sectors.get(m.symbol) || null;
    const peers = sector
      ? candidates.filter((c) => c.symbol !== m.symbol && sectors.get(c.symbol) === sector)
      : [];
    const peerMedian = peers.length >= 3 ? median(peers.map((p) => p.priorReturn)) : null;
    const relative = peerMedian === null ? null : m.priorReturn - peerMedian;
    const role =
      response === null
        ? "缺口"
        : m.priorReturn > 0 && response < 0
          ? "高开回吐"
          : m.priorReturn < 0 && response > 0
            ? "低开修复"
            : relative !== null && relative > 0 && response > 0
              ? "相对领强"
              : volume !== null && volume > 1 && response <= 0
                ? "放量受压"
                : "活跃参照";
    return {
      symbol: m.symbol,
      group: m.group,
      role,
      trend,
      drawdown,
      volume,
      response,
      sector,
      peers: peers.length,
      relative,
    };
  });
  // Keep half the original activity leaders. Use remaining slots for distinct, testable roles, then fill in activity order.
  const chosen = new Map<string, (typeof rows)[number]>();
  for (const group of new Set(rows.map((r) => r.group))) {
    const cohort = rows.filter((r) => r.group === group);
    const picks = new Set(cohort.slice(0, Math.ceil(perGroup / 2)));
    for (const role of ["高开回吐", "低开修复", "相对领强", "放量受压"]) {
      if (picks.size >= perGroup) break;
      const candidate = cohort.find((r) => r.role === role && !picks.has(r));
      if (candidate) picks.add(candidate);
    }
    for (const r of cohort) {
      if (picks.size >= perGroup) break;
      picks.add(r);
    }
    for (const r of picks) chosen.set(r.symbol, r);
  }
  return chosen;
}
