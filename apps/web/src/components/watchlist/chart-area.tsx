"use client";

import { cn } from "@epoch/ui";
import { Columns3, Rows3, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PricePanel } from "@/components/symbol/price-panel";
import { useI18n } from "@/lib/i18n";
import {
  type ChartPanelRef,
  MAX_CHART_PANELS,
  nextPanelLayout,
  type PanelLayout,
  panelGridStyle,
} from "./model";

/**
 * Right-hand comparison area.
 *
 * The panels share one grid whose templates come from the pure `panelGridStyle`
 * helper: `rows` is the up/down split and `cols` the left/right split. Every
 * panel owns its own period toggle; a missing or empty candle series renders an
 * explicit 暂无 state instead of an empty canvas.
 */
export function ChartArea({
  panels,
  layout,
  onLayoutChange,
  onClose,
  onCloseAll,
  /** Free-float shares per symbol (from the market map); the chip ladder needs it. */
  floatSharesFor,
  className,
}: {
  panels: readonly ChartPanelRef[];
  layout: PanelLayout;
  onLayoutChange: (layout: PanelLayout) => void;
  onClose: (symbol: string) => void;
  onCloseAll: () => void;
  floatSharesFor?: (symbol: string) => number | null;
  className?: string;
}) {
  const { t } = useI18n();

  return (
    <div className={cn("flex min-h-0 min-w-0 flex-col gap-1.5", className)}>
      <div className="flex shrink-0 items-center gap-2 px-1">
        <h2 className="shrink-0 text-[11px] font-medium text-foreground">
          {t("watchlist.chart.count", { count: panels.length, max: MAX_CHART_PANELS })}
        </h2>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onLayoutChange(nextPanelLayout(layout))}
            aria-label={`${t("watchlist.chart.layout.toggle")}: ${t(
              layout === "rows" ? "watchlist.chart.layout.cols" : "watchlist.chart.layout.rows",
            )}`}
            title={t(
              layout === "rows" ? "watchlist.chart.layout.cols" : "watchlist.chart.layout.rows",
            )}
            className="inline-flex items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
          >
            {layout === "rows" ? (
              <Rows3 className="size-3" aria-hidden />
            ) : (
              <Columns3 className="size-3" aria-hidden />
            )}
            {t(layout === "rows" ? "watchlist.chart.layout.rows" : "watchlist.chart.layout.cols")}
          </button>
          {panels.length > 0 ? (
            <button
              type="button"
              onClick={onCloseAll}
              className="rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
            >
              {t("watchlist.chart.closeAll")}
            </button>
          ) : null}
        </div>
      </div>

      {panels.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border/70 p-4 text-center">
          <p className="text-[11px] text-muted">{t("watchlist.chart.empty")}</p>
          <p className="text-[10px] text-faint">{t("watchlist.chart.emptyHint")}</p>
        </div>
      ) : (
        <div
          className="grid min-h-0 flex-1 gap-1.5"
          style={panelGridStyle(layout, panels.length)}
          data-chart-layout={layout}
        >
          {panels.map((panel, index) => (
            <ChartPanel
              key={panel.symbol}
              panel={panel}
              index={index}
              onClose={() => onClose(panel.symbol)}
              floatShares={floatSharesFor?.(panel.symbol) ?? null}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ChartPanel({
  panel,
  index,
  onClose,
  floatShares,
}: {
  panel: ChartPanelRef;
  index: number;
  onClose: () => void;
  floatShares: number | null;
}) {
  const { t } = useI18n();
  const sectionRef = useRef<HTMLElement>(null);
  const [chartHeight, setChartHeight] = useState(0);

  useEffect(() => {
    const element = sectionRef.current;
    if (element === null) return;
    // Chrome above the plot inside the card: panel header + card header + toolbar
    // rows + chip stats strip. Measured once from the cell so the chart fills the
    // rest without the chart's own size feeding back into the cell height.
    const CHROME = 132;
    const observer = new ResizeObserver(() => {
      const next = Math.max(160, element.clientHeight - CHROME);
      setChartHeight((current) => (Math.abs(current - next) > 4 ? next : current));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <section
      ref={sectionRef}
      aria-label={t("watchlist.chart.panel", { index: index + 1 })}
      data-chart-panel={panel.symbol}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border/80 bg-surface/40"
    >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2 py-1">
        <span className="min-w-0 truncate text-[11px] font-medium text-foreground">
          {panel.name}
        </span>
        <span className="num shrink-0 text-[9px] text-faint">{panel.symbol}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={`${t("watchlist.chart.remove")}: ${panel.name}`}
          className="ml-auto rounded p-0.5 text-faint transition-colors hover:bg-panel/60 hover:text-foreground"
        >
          <X className="size-3" aria-hidden />
        </button>
      </header>
      {/* 与个股页完全同一个组件：分时（当日）/日 K、画线工具、筹码峰、指标切换。 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <PricePanel
          symbol={panel.symbol}
          currency="CNY"
          floatShares={floatShares}
          compact
          defaultTab="intraday"
          height={chartHeight > 0 ? chartHeight : undefined}
        />
      </div>
    </section>
  );
}
