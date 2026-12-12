"use client";

import type { AssetClass } from "@epoch/core";
import { Button, cn, Input } from "@epoch/ui";
import { RefreshCw, Search } from "lucide-react";
import { MarketTabs } from "@/components/market/market-tabs";
import { assetClassLabelKey, type TranslationKey, useI18n } from "@/lib/i18n";
import { REFRESH_CADENCES, type RefreshCadence, type WorkbenchView } from "@/lib/workbench";

const VIEWS: Array<{ value: WorkbenchView; key: TranslationKey }> = [
  { value: "all", key: "workbench.view.all" },
  { value: "hot", key: "workbench.view.hot" },
  { value: "warm", key: "workbench.view.warm" },
  { value: "cold", key: "workbench.view.cold" },
];

const ASSET_CLASSES: Array<AssetClass | "all"> = ["all", "equity", "etf", "index", "crypto"];

/** Maps a refresh cadence to its translation key without losing the key type. */
function cadenceKey(cadence: RefreshCadence): TranslationKey {
  return `workbench.refresh.${cadence}`;
}

const CADENCES: Array<{ value: RefreshCadence; key: TranslationKey }> = [
  ...REFRESH_CADENCES.map((item) => ({
    value: item.value,
    key: cadenceKey(item.value),
  })),
  { value: "off", key: cadenceKey("off") },
];

export function WorkbenchToolbar({
  market,
  onMarketChange,
  view,
  onViewChange,
  assetClass,
  onAssetClassChange,
  query,
  onQueryChange,
  cadence,
  onCadenceChange,
  isFetching,
  onRefresh,
  shown,
  total,
}: {
  market: string;
  onMarketChange: (market: string) => void;
  view: WorkbenchView;
  onViewChange: (view: WorkbenchView) => void;
  assetClass: AssetClass | "all";
  onAssetClassChange: (assetClass: AssetClass | "all") => void;
  query: string;
  onQueryChange: (query: string) => void;
  cadence: RefreshCadence;
  onCadenceChange: (cadence: RefreshCadence) => void;
  isFetching: boolean;
  onRefresh: () => void;
  shown: number;
  total: number;
}) {
  const { t } = useI18n();

  return (
    <div
      aria-label={t("workbench.toolbar.label")}
      className="rounded-xl border border-border/80 bg-surface/50 p-2"
      role="toolbar"
    >
      <div className="flex flex-wrap items-center gap-2">
        <MarketTabs value={market} onChange={onMarketChange} />

        <fieldset
          aria-label={t("workbench.view.label")}
          className="inline-flex min-w-0 items-center gap-0.5 rounded-md border border-border/70 bg-background/40 p-0.5"
        >
          {VIEWS.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={view === item.value}
              onClick={() => onViewChange(item.value)}
              className={cn(
                "rounded px-2.5 py-1 text-[11px] font-medium transition-colors",
                view === item.value
                  ? "bg-panel text-foreground shadow-sm"
                  : "text-muted hover:text-foreground",
              )}
            >
              {t(item.key)}
            </button>
          ))}
        </fieldset>

        <div className="ml-auto flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <Input
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder={t("workbench.filter.query")}
              aria-label={t("workbench.filter.query")}
              className="h-8 pl-8 text-[11px]"
            />
          </div>

          <fieldset
            aria-label={t("workbench.refresh.label")}
            className="inline-flex min-w-0 items-center gap-0.5 rounded-md border border-border/70 bg-background/40 p-0.5"
          >
            {CADENCES.map((item) => (
              <button
                key={item.value}
                type="button"
                aria-pressed={cadence === item.value}
                onClick={() => onCadenceChange(item.value)}
                className={cn(
                  "num rounded px-2 py-1 text-[10px] font-medium transition-colors",
                  cadence === item.value
                    ? "bg-panel text-foreground shadow-sm"
                    : "text-muted hover:text-foreground",
                )}
              >
                {t(item.key)}
              </button>
            ))}
          </fieldset>

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onRefresh}
            aria-label={t("workbench.refresh.now")}
            title={t("workbench.refresh.now")}
          >
            <RefreshCw className={cn("size-3.5", isFetching && "animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
        <span className="eyebrow">{t("workbench.filter.asset")}</span>
        <div className="inline-flex flex-wrap items-center gap-1">
          {ASSET_CLASSES.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={assetClass === item}
              onClick={() => onAssetClassChange(item)}
              className={cn(
                "rounded border px-2 py-0.5 text-[10px] font-medium transition-colors",
                assetClass === item
                  ? "border-border-strong bg-panel text-foreground"
                  : "border-border/60 bg-transparent text-muted hover:text-foreground",
              )}
            >
              {t(assetClassLabelKey(item))}
            </button>
          ))}
        </div>
        <span className="num ml-auto text-[10px] text-faint">
          {t("workbench.count", { shown, total })}
        </span>
      </div>
    </div>
  );
}
