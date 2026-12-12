"use client";

import { cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { SourceBadge } from "@/components/dashboard/freshness";
import { type MapWeightBasis, mapTreemapModel } from "@/components/dashboard/market-map-model";
import { Treemap } from "@/components/dashboard/treemap";
import { INDEX_SYMBOLS } from "@/components/overview/live-indices";
import { useI18n } from "@/lib/i18n";
import {
  indexQuotesQuery,
  MARKET_MAP_DEFAULT_LIMIT,
  marketMapQuery,
  marketPoolsQuery,
} from "@/lib/queries";

/** Registry indices plus the CSI 300, matching the home desk strip. */
const DESK_INDEX_SYMBOLS = [...INDEX_SYMBOLS, "000300.SH"] as const;

/** Colour scale of the heatmap, strongest fall to strongest rise. */
const LEGEND: ReadonlyArray<{ className: string; label: string }> = [
  { className: "bg-up/90", label: "-7" },
  { className: "bg-up/60", label: "-5" },
  { className: "bg-up/30", label: "-3" },
  { className: "bg-panel/70", label: "0" },
  { className: "bg-down/30", label: "+3" },
  { className: "bg-down/60", label: "+5" },
  { className: "bg-down/90", label: "+7" },
];

/** Weighted mean change of one painted group (weights are the tile areas). */
function groupAverage(nodes: readonly { changePercent: number; weight: number | null }[]): number {
  let weighted = 0;
  let total = 0;
  for (const node of nodes) {
    const weight = node.weight ?? 0;
    if (weight <= 0) continue;
    weighted += node.changePercent * weight;
    total += weight;
  }
  if (total > 0) return weighted / total;
  if (nodes.length === 0) return 0;
  return nodes.reduce((sum, node) => sum + node.changePercent, 0) / nodes.length;
}

function pct(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
}

/**
 * The markets desk: one full-bleed board instead of a centred article.
 *
 * Three rails, no page margins — left (indices + breadth), centre (the
 * whole-market heatmap with its colour legend), right (industry ranking + the
 * limit-up pool). Both weight tabs share this shell; only the tile areas change,
 * which keeps the reading position identical when switching lenses.
 */
export function MarketsDesk({ weight }: { weight: MapWeightBasis }) {
  const { t } = useI18n();
  const router = useRouter();

  const mapQuery = useQuery(
    marketMapQuery("cn", { weight, limit: MARKET_MAP_DEFAULT_LIMIT, staleTime: 30_000 }),
  );
  const indices = useQuery(indexQuotesQuery(DESK_INDEX_SYMBOLS, { staleTime: 5_000 }));
  const pool = useQuery(marketPoolsQuery("limit_up"));

  const map = mapQuery.data?.status === "ok" ? mapQuery.data.data : null;
  const model = useMemo(() => (map ? mapTreemapModel(map, { weight }) : null), [map, weight]);

  const industries = useMemo(() => {
    if (!model) return [];
    return model.groups
      .map((group) => ({
        key: group.key,
        label: group.label,
        average: groupAverage(group.nodes),
        weight: group.nodes.reduce((sum, node) => sum + (node.weight ?? 0), 0),
        leader: [...group.nodes].sort((left, right) => right.changePercent - left.changePercent)[0],
      }))
      .sort((left, right) => right.weight - left.weight);
  }, [model]);

  const quoteBySymbol = useMemo(() => {
    const entries = indices.data?.status === "ok" ? (indices.data.data?.quotes ?? []) : [];
    return new Map(entries.map((quote) => [quote.symbol, quote]));
  }, [indices.data]);

  const breadth = map?.breadth;
  const breadthTotal = breadth ? breadth.bins.reduce((sum, bin) => sum + bin.count, 0) : 0;
  const maxBin = breadth ? Math.max(1, ...breadth.bins.map((bin) => bin.count)) : 1;

  const poolRows = pool.data?.status === "ok" ? pool.data.data.rows.slice(0, 10) : [];
  const caption =
    weight === "amount"
      ? t("markets.heatmap.captionAmount")
      : t("markets.heatmap.captionMarketCap");

  return (
    <div className="grid min-h-0 flex-1 gap-2 lg:grid-cols-[minmax(220px,240px)_minmax(0,1fr)_minmax(300px,330px)]">
      {/* Left rail: indices and breadth. */}
      <div className="flex min-h-0 flex-col gap-2">
        <section className="rounded-lg border border-border/60 bg-panel/40 p-2">
          <header className="mb-1.5 flex items-center justify-between gap-2">
            <h2 className="text-[11px] font-semibold text-foreground">
              {t("markets.rail.indices")}
            </h2>
            <SourceBadge
              source={indices.data?.status === "ok" ? "api" : "none"}
              asOf={null}
              cached={indices.data?.status !== "ok"}
            />
          </header>
          <ul className="space-y-1">
            {DESK_INDEX_SYMBOLS.map((symbol) => {
              const quote = quoteBySymbol.get(symbol);
              const change = quote?.changePercent ?? null;
              return (
                <li key={symbol}>
                  <button
                    type="button"
                    onClick={() => router.push(`/symbols/${encodeURIComponent(symbol)}`)}
                    className="flex w-full items-baseline justify-between gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-surface/60"
                  >
                    <span className="min-w-0 truncate text-[10px] text-muted">{symbol}</span>
                    <span className="num shrink-0 text-[11px] text-foreground">
                      {quote ? quote.price.toFixed(2) : "—"}
                    </span>
                    <span
                      className={cn(
                        "num w-14 shrink-0 text-right text-[10px]",
                        change === null ? "text-faint" : change >= 0 ? "text-down" : "text-up",
                      )}
                    >
                      {change === null ? "—" : pct(change)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="flex min-h-0 flex-1 flex-col rounded-lg border border-border/60 bg-panel/40 p-2">
          <header className="mb-1 flex items-baseline justify-between gap-2">
            <h2 className="text-[11px] font-semibold text-foreground">
              {t("markets.rail.breadth")}
            </h2>
            <span className="num text-[9px] text-faint">
              {t("markets.heatmap.breadth", { count: map?.total ?? 0 })}
            </span>
          </header>
          {breadth ? (
            <ul className="flex min-h-0 flex-1 flex-col justify-between gap-0.5 py-0.5">
              {breadth.bins.map((bin, index) => {
                const negative = index < 4;
                return (
                  <li key={bin.bucket} className="flex items-center gap-1.5">
                    <span className="num w-11 shrink-0 text-right text-[9px] text-faint">
                      {bin.bucket}
                    </span>
                    <span className="relative h-2 min-w-0 flex-1 overflow-hidden rounded-sm bg-surface/60">
                      <span
                        className={cn(
                          "absolute inset-y-0 left-0",
                          negative ? "bg-up/70" : "bg-down/70",
                        )}
                        style={{ width: `${Math.round((bin.count / maxBin) * 100)}%` }}
                      />
                    </span>
                    <span className="num w-9 shrink-0 text-right text-[9px] text-muted">
                      {bin.count}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <Skeleton className="h-full w-full rounded" />
          )}
          <p className="num mt-1 border-t border-border/50 pt-1 text-[9px] text-faint">
            {t("home.map.upDownFlat", {
              up: breadth?.up ?? 0,
              down: breadth?.down ?? 0,
              flat: breadth?.flat ?? 0,
            })}
            {breadthTotal > 0 ? ` · ${breadthTotal}` : ""}
          </p>
        </section>
      </div>

      {/* Centre: the heatmap itself. */}
      <section className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-panel/40">
        <header className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/50 px-2 py-1.5">
          <h2 className="text-[11px] font-semibold text-foreground">
            {weight === "amount"
              ? t("markets.heatmap.titleAmount")
              : t("markets.heatmap.titleMarketCap")}
          </h2>
          <span className="num text-[9px] text-faint">
            {t("home.map.groups", {
              groups: model?.groups.length ?? 0,
              nodes: model?.nodes ?? 0,
            })}
          </span>
          <span className="flex items-center gap-1">
            {LEGEND.map((entry) => (
              <span
                key={entry.label}
                className={cn("h-2 w-4 rounded-sm", entry.className)}
                title={`${entry.label}%`}
              />
            ))}
            <span className="num text-[9px] text-faint">%</span>
          </span>
          <span className="ml-auto flex items-center gap-2">
            <SourceBadge
              source={map ? "api" : "none"}
              asOf={map?.asOf ?? null}
              cached={map?.source === "stored"}
            />
          </span>
        </header>
        <p className="px-2 pt-1 text-[9px] leading-4 text-faint">{caption}</p>
        <div className="min-h-0 flex-1 px-1.5 pb-1.5">
          {model ? (
            <Treemap
              groups={model.groups}
              className="h-full min-h-[420px]"
              emptyLabel={t("home.map.empty")}
            />
          ) : (
            <Skeleton className="h-full min-h-[420px] w-full rounded" />
          )}
        </div>
      </section>

      {/* Right rail: industry ranking and the limit-up pool. */}
      <div className="flex min-h-0 flex-col gap-2">
        <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border/60 bg-panel/40">
          <header className="flex items-baseline justify-between gap-2 border-b border-border/50 px-2 py-1.5">
            <h2 className="text-[11px] font-semibold text-foreground">
              {t("home.map.industryRank")}
            </h2>
            <span className="num text-[9px] text-faint">
              {t("home.map.rankHint", { count: industries.length })}
            </span>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <table className="w-full text-[10px]">
              <thead className="sticky top-0 bg-panel/95 text-faint">
                <tr>
                  <th className="px-1.5 py-1 text-left font-medium">{t("home.map.industry")}</th>
                  <th className="px-1 py-1 text-right font-medium">{t("home.map.avgChange")}</th>
                  <th className="px-1.5 py-1 text-right font-medium">{t("home.map.leader")}</th>
                </tr>
              </thead>
              <tbody>
                {industries.map((row) => (
                  <tr key={row.key} className="border-t border-border/30">
                    <td className="truncate px-1.5 py-[3px] text-muted">{row.label}</td>
                    <td
                      className={cn(
                        "num px-1 py-[3px] text-right",
                        row.average >= 0 ? "text-down" : "text-up",
                      )}
                    >
                      {pct(row.average)}
                    </td>
                    <td className="max-w-[7rem] px-1.5 py-[3px] text-right">
                      {row.leader ? (
                        <button
                          type="button"
                          onClick={() =>
                            router.push(`/symbols/${encodeURIComponent(row.leader!.symbol)}`)
                          }
                          className="num truncate text-foreground/80 hover:text-accent"
                          title={row.leader.symbol}
                        >
                          {row.leader.name}
                        </button>
                      ) : (
                        <span className="text-faint">—</span>
                      )}
                    </td>
                  </tr>
                ))}
                {industries.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-2 py-6 text-center text-faint">
                      {t("home.map.empty")}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>

        <section className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border/60 bg-panel/40">
          <header className="flex items-baseline justify-between gap-2 border-b border-border/50 px-2 py-1.5">
            <h2 className="text-[11px] font-semibold text-foreground">
              {t("markets.rail.limitUp")}
            </h2>
            <span className="num text-[9px] text-faint">
              {pool.data?.status === "ok" ? pool.data.data.rows.length : 0}
            </span>
          </header>
          <div className="max-h-[240px] overflow-y-auto">
            <table className="w-full text-[10px]">
              <thead className="sticky top-0 bg-panel/95 text-faint">
                <tr>
                  <th className="px-1.5 py-1 text-left font-medium">{t("cockpit.table.name")}</th>
                  <th className="px-1 py-1 text-right font-medium">{t("cockpit.table.change")}</th>
                  <th className="px-1 py-1 text-right font-medium">
                    {t("cockpit.table.boardCount")}
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    {t("cockpit.table.sealTime")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {poolRows.map((row) => (
                  <tr key={row.symbol} className="border-t border-border/30">
                    <td className="max-w-[8rem] truncate px-1.5 py-[3px]">
                      <button
                        type="button"
                        onClick={() => router.push(`/symbols/${encodeURIComponent(row.symbol)}`)}
                        className="truncate text-foreground/85 hover:text-accent"
                        title={`${row.name} ${row.symbol}`}
                      >
                        {row.name || row.symbol}
                      </button>
                    </td>
                    <td className="num px-1 py-[3px] text-right text-down">
                      {pct(row.changePercent)}
                    </td>
                    <td className="num px-1 py-[3px] text-right text-muted">
                      {row.boardCount ?? "—"}
                    </td>
                    <td className="num px-1.5 py-[3px] text-right text-muted">
                      {row.firstSealTime ?? "—"}
                    </td>
                  </tr>
                ))}
                {poolRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-2 py-4 text-center text-faint">
                      {t("markets.rail.poolEmpty")}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
