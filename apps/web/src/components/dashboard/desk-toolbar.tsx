"use client";

import { cn } from "@epoch/ui";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { MarketTabs } from "@/components/market/market-tabs";
import { useI18n } from "@/lib/i18n";
import { DataSourceHealth } from "./data-health";

export type DeskView = "marketCap" | "amount";
export interface DeskControls {
  market: string;
  view: DeskView;
  onMarketChange: (market: string) => void;
  onViewChange: (view: DeskView) => void;
}

/**
 * Desk top bar: the page title, the feed freshness line, a manual refresh, the
 * market tabs and the datasource health badge.
 *
 * Navigation, search and preferences stay in the site header; this row only
 * carries the desk's own context. It is deliberately one slim row — the page is
 * budgeted to exactly one viewport, so every row above the columns is height
 * taken away from the treemap. The market tabs keep the same registry-driven
 * control the dashboard always used (A-shares / US / HK / crypto).
 */
export function DeskToolbar({
  controls,
  badge,
  fetching,
  onRefresh,
}: {
  controls: DeskControls;
  /** Freshness badge of the index strip, rendered next to the feed label. */
  badge?: ReactNode;
  fetching: boolean;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const { market, view, onMarketChange, onViewChange } = controls;
  const views = [
    {
      id: "marketCap",
      label: t(market === "cn" ? "markets.heatmap.tabMarketCap" : "home.desk.heatmap"),
    },
    { id: "amount", label: t("markets.heatmap.tabAmount") },
  ] as const;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
      <h1 className="shrink-0 text-[13px] font-semibold leading-5 tracking-tight text-foreground">
        {t("nav.group.market")}
      </h1>
      <span className="inline-flex shrink-0 items-center gap-1 text-[9px] leading-4 text-muted">
        <span className="relative flex size-1.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-50" />
          <span className="relative inline-flex size-1.5 rounded-full bg-accent" />
        </span>
        <span className="hidden sm:inline">{t("home.syntheticFeed")}</span>
      </span>
      <span className="inline-flex min-w-0 shrink items-center gap-1">{badge}</span>
      <button
        type="button"
        onClick={onRefresh}
        aria-label={t("home.refresh")}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded text-faint transition-colors hover:text-foreground"
      >
        <RefreshCw className={cn("size-3", fetching && "animate-spin")} aria-hidden />
      </button>

      <MarketTabs
        value={market}
        onChange={onMarketChange}
        className="ml-1 [&_button]:px-2 [&_button]:py-1"
      />

      <div
        role="tablist"
        aria-label={t("nav.group.market")}
        className="inline-flex rounded-md border border-border/70 p-0.5"
      >
        {views.map(({ id, label }) =>
          id === "amount" && market !== "cn" ? null : (
            <button
              type="button"
              role="tab"
              key={id}
              aria-selected={view === id}
              onClick={() => onViewChange(id)}
              className={cn(
                "rounded px-2 py-1 text-[11px] font-medium transition-colors",
                view === id ? "bg-panel text-foreground" : "text-muted hover:text-foreground",
              )}
            >
              {label}
            </button>
          ),
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <DataSourceHealth />
      </div>
    </div>
  );
}
