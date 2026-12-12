"use client";

import { cn } from "@epoch/ui";
import { RefreshCw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { shortDate } from "./desk-model";
import {
  MAP_BASIS_LABEL_KEY,
  MAP_UNIVERSE_HINT_KEY,
  MAP_UNIVERSE_LABEL_KEY,
  MAP_UNIVERSES,
  type MapUniverse,
  type MapWeightBasis,
} from "./market-map-model";

/**
 * The whole-market map's own top row: universe switch, data date, group/node
 * count, painted basis and the refresh cadence.
 *
 * It lives inside the heatmap panel (the site header keeps navigation, search
 * and the datasource health badge), because these controls belong to the map,
 * not to the page.
 *
 * The two universes are honest about what they are: `全市场` is the top N by
 * market cap of the live whole-market snapshot, and `沪深300（近似）` is the same
 * ranking capped at 300 — an approximation, never presented as the official
 * index. A basis chip appears whenever the tiles could not be painted with the
 * requested column (the older stored payload has no market caps), so the area
 * on screen is never silently a different measure than the hint says.
 */
export function MapToolbar({
  universe,
  onUniverseChange,
  limit,
  asOf,
  groups,
  nodes,
  basis,
  mapReady,
  pollSeconds,
  polling,
  refreshing,
  onRefresh,
}: {
  universe: MapUniverse;
  onUniverseChange: (universe: MapUniverse) => void;
  limit: number;
  asOf: string | null;
  groups: number;
  nodes: number;
  /** Basis actually painted; `null` while the fallback heatmap is shown. */
  basis: MapWeightBasis | null;
  mapReady: boolean;
  pollSeconds: number;
  polling: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const date = shortDate(asOf);
  return (
    <div className="flex min-h-[26px] shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/40 px-2 py-0.5">
      <fieldset className="m-0 inline-flex min-w-0 shrink-0 items-center overflow-hidden rounded border-0 border-border/70 p-0 ring-1 ring-border/70">
        <legend className="sr-only">{t("home.map.universeLabel")}</legend>
        {MAP_UNIVERSES.map((entry, index) => {
          const active = universe === entry;
          // The CSI 300 approximation needs the whole-market snapshot; the
          // fallback heatmap cannot narrow its universe, so the control is
          // disabled (not silently pretending) until the map is ready.
          const disabled = entry === "csi300" && !mapReady;
          return (
            <button
              key={entry}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              title={t(MAP_UNIVERSE_HINT_KEY[entry], { count: limit })}
              onClick={() => onUniverseChange(entry)}
              className={cn(
                "px-1.5 py-0.5 text-[9px] font-medium transition-colors",
                index > 0 && "border-l border-border/60",
                active ? "bg-panel text-foreground" : "text-muted",
                disabled ? "cursor-not-allowed text-faint/70" : "hover:text-foreground",
              )}
            >
              {t(MAP_UNIVERSE_LABEL_KEY[entry])}
            </button>
          );
        })}
      </fieldset>

      <span className="num shrink-0 text-[9px] leading-4 text-faint">
        {date ? t("home.map.dataDate", { date }) : "—"}
      </span>
      <span className="num min-w-0 truncate text-[9px] leading-4 text-muted">
        {t("home.map.groups", { groups, nodes })}
      </span>
      {mapReady ? (
        <span className="num shrink-0 text-[9px] leading-4 text-faint">
          {t("home.map.topN", { count: limit })}
        </span>
      ) : null}
      {basis !== null && basis !== "marketCap" ? (
        <span
          title={t("home.map.basisFallback")}
          className="inline-flex shrink-0 items-center gap-1 text-[9px] leading-4 text-warning"
        >
          <span aria-hidden className="size-1 shrink-0 rounded-full bg-warning" />
          {t(MAP_BASIS_LABEL_KEY[basis])}
        </span>
      ) : null}
      {mapReady ? null : (
        <span className="inline-flex min-w-0 items-center gap-1 text-[9px] leading-4 text-warning">
          <span aria-hidden className="size-1 shrink-0 rounded-full bg-warning" />
          <span className="truncate">{t("home.map.fallback")}</span>
        </span>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <span className="num text-[9px] leading-4 text-faint">
          {polling
            ? t("home.map.refreshHint", { seconds: pollSeconds })
            : t("home.map.refreshClosed")}
        </span>
        <button
          type="button"
          onClick={onRefresh}
          aria-label={t("home.refresh")}
          className="inline-flex size-4 items-center justify-center rounded text-faint transition-colors hover:text-foreground"
        >
          <RefreshCw className={cn("size-3", refreshing && "animate-spin")} aria-hidden />
        </button>
      </div>
    </div>
  );
}
