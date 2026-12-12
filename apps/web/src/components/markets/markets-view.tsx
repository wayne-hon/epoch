"use client";

import type { AssetClass, InstrumentSummary } from "@epoch/core";
import { formatPercent, formatPrice, formatVolume } from "@epoch/core";
import { Badge, cn, Input, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Sparkline } from "@/components/charts/sparkline";
import { MarketTabs } from "@/components/market/market-tabs";
import { MarketsDesk } from "@/components/markets/markets-desk";
import { ErrorState } from "@/components/ui/error-state";
import { assetClassLabelKey, type TranslationKey, useI18n } from "@/lib/i18n";
import { instrumentCatalogQuery, instrumentsQuery } from "@/lib/queries";

type SortKey = "symbol" | "price" | "changePercent" | "volume";

/** The three views of the markets page: two treemap lenses and the list. */
type MarketsViewTab = "marketCap" | "amount" | "list";

const MARKETS_VIEWS: ReadonlyArray<{ value: MarketsViewTab; key: TranslationKey }> = [
  { value: "marketCap", key: "markets.heatmap.tabMarketCap" },
  { value: "amount", key: "markets.heatmap.tabAmount" },
  { value: "list", key: "markets.heatmap.tabList" },
];

const FILTERS: Array<{ value: "all" | AssetClass; key: TranslationKey }> = [
  { value: "all", key: "markets.filter.all" },
  { value: "equity", key: "markets.filter.equity" },
  { value: "etf", key: "markets.filter.etf" },
  { value: "index", key: "markets.filter.index" },
  { value: "crypto", key: "markets.filter.crypto" },
  { value: "fund", key: "markets.filter.fund" },
  { value: "futures", key: "markets.filter.futures" },
];

export function MarketsView() {
  const router = useRouter();
  const { t } = useI18n();
  const [market, setMarket] = useState("cn");
  const { data, isPending, isError, error, refetch } = useQuery(
    instrumentsQuery({ market, limit: 200 }),
  );
  const [filter, setFilter] = useState<"all" | AssetClass>("all");
  const catalogMode = filter === "fund" || filter === "futures";
  const [view, setView] = useState<MarketsViewTab>("marketCap");
  const [query, setQuery] = useState("");
  const catalogQuery = useQuery({
    ...instrumentCatalogQuery({ market, assetClass: filter, q: query, limit: 200 }),
    enabled: catalogMode,
  });
  const [sort, setSort] = useState<{ key: SortKey; direction: "asc" | "desc" }>({
    key: "changePercent",
    direction: "desc",
  });

  const instruments = useMemo(() => {
    const rows = (data?.instruments ?? []).filter((instrument) => {
      if (filter !== "all" && instrument.assetClass !== filter) return false;
      const needle = query.trim().toLowerCase();
      if (!needle) return true;
      return (
        instrument.symbol.toLowerCase().includes(needle) ||
        instrument.name.toLowerCase().includes(needle) ||
        (instrument.sector ?? "").toLowerCase().includes(needle)
      );
    });

    return [...rows].sort((a, b) => compare(a, b, sort.key, sort.direction));
  }, [data, filter, query, sort]);

  function toggleSort(key: SortKey) {
    setSort((current) =>
      current.key === key
        ? { key, direction: current.direction === "asc" ? "desc" : "asc" }
        : { key, direction: key === "symbol" ? "asc" : "desc" },
    );
  }

  return (
    <div
      className={cn(
        "flex min-h-[640px] flex-col gap-2 px-1.5 pb-1.5 pt-2",
        // One screen on a desktop: the board is a terminal, not an article, so
        // it owns the viewport instead of floating in page margins. Smaller
        // viewports scroll (the rails keep their own scroll areas).
        view === "list" ? "min-h-screen" : "lg:h-[calc(100dvh-57px)] lg:min-h-0 lg:overflow-hidden",
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            {t("markets.title")}
          </h1>
          <span className="text-[10px] text-faint">{t("markets.subtitle")}</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("markets.searchPlaceholder")}
              className="h-8 w-56 pl-8 text-[11px]"
              aria-label={t("markets.searchPlaceholder")}
            />
          </div>
          <Badge variant="outline">
            {t("markets.listed", {
              count: catalogMode ? (catalogQuery.data?.total ?? 0) : instruments.length,
            })}
          </Badge>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {catalogMode ? null : (
          <div
            role="tablist"
            aria-label={t("markets.heatmap.hint")}
            className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-surface/50 p-1"
          >
            {MARKETS_VIEWS.map((item) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={view === item.value}
                onClick={() => setView(item.value)}
                className={cn(
                  "rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors",
                  view === item.value
                    ? "bg-panel text-foreground shadow-sm"
                    : "text-muted hover:text-foreground",
                )}
              >
                {t(item.key)}
              </button>
            ))}
          </div>
        )}
        <MarketTabs
          value={market}
          onChange={(next) => {
            setMarket(next);
            // The heatmaps are A-share only; other universes are lists.
            if (next !== "cn") setView("list");
          }}
        />
        <p className="hidden text-[10px] leading-4 text-faint xl:block">
          {t("markets.heatmap.hint")}
        </p>
      </div>

      {view !== "list" ? <MarketsDesk weight={view} /> : null}

      {view === "list" && !catalogMode ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-surface/50 p-1">
              {FILTERS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => {
                    setFilter(item.value);
                    if (item.value === "fund" || item.value === "futures") setView("list");
                  }}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors",
                    filter === item.value
                      ? "bg-panel text-foreground shadow-sm"
                      : "text-muted hover:text-foreground",
                  )}
                >
                  {t(item.key)}
                </button>
              ))}
            </div>
          </div>

          {isError ? (
            <div className="mt-10">
              <ErrorState error={error} onRetry={() => void refetch()} />
            </div>
          ) : isPending ? (
            <div className="mt-6 space-y-2">
              {Array.from({ length: 8 }).map((_, index) => (
                <Skeleton key={index} className="h-14 w-full rounded-lg" />
              ))}
            </div>
          ) : (
            <div className="mt-6 overflow-x-auto rounded-xl border border-border/80 bg-surface/40">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                    <SortableHeader
                      label={t("markets.table.instrument")}
                      active={sort.key === "symbol"}
                      direction={sort.direction}
                      onClick={() => toggleSort("symbol")}
                      align="left"
                    />
                    <th className="px-4 py-3 font-medium">{t("markets.table.sector")}</th>
                    <SortableHeader
                      label={t("markets.table.last")}
                      active={sort.key === "price"}
                      direction={sort.direction}
                      onClick={() => toggleSort("price")}
                    />
                    <SortableHeader
                      label={t("markets.table.change")}
                      active={sort.key === "changePercent"}
                      direction={sort.direction}
                      onClick={() => toggleSort("changePercent")}
                    />
                    <SortableHeader
                      label={t("markets.table.volume")}
                      active={sort.key === "volume"}
                      direction={sort.direction}
                      onClick={() => toggleSort("volume")}
                    />
                    <th className="hidden w-28 px-4 py-3 text-right font-medium lg:table-cell">
                      {t("markets.table.trend")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {instruments.map((instrument) => (
                    <MarketRow
                      key={instrument.symbol}
                      instrument={instrument}
                      onOpen={() => router.push(`/symbols/${instrument.symbol}`)}
                    />
                  ))}
                  {instruments.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-16 text-center text-xs text-faint">
                        {t("markets.empty")}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : null}

      {view === "list" && catalogMode ? (
        <div className="mt-2 flex min-h-0 flex-col gap-2">
          <p className="text-[10px] text-faint">
            {t("markets.catalog.note", {
              total: catalogQuery.data?.total ?? 0,
              shown: catalogQuery.data?.instruments.length ?? 0,
            })}
          </p>
          {catalogQuery.isError ? (
            <ErrorState
              error={catalogQuery.error as unknown}
              onRetry={() => void catalogQuery.refetch()}
            />
          ) : catalogQuery.isPending ? (
            <div className="mt-2 space-y-2">
              {Array.from({ length: 8 }).map((_, index) => (
                <Skeleton key={index} className="h-10 w-full rounded-lg" />
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border/80 bg-surface/40">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                    <th className="px-4 py-2 font-medium">{t("markets.table.instrument")}</th>
                    <th className="px-4 py-2 font-medium">{t("markets.catalog.board")}</th>
                    <th className="px-4 py-2 font-medium">{t("markets.catalog.exchange")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(catalogQuery.data?.instruments ?? []).map((row) => (
                    <tr
                      key={row.symbol}
                      className="cursor-pointer border-t border-border/50 transition-colors hover:bg-panel/40"
                      onClick={() => router.push(`/symbols/${encodeURIComponent(row.symbol)}`)}
                    >
                      <td className="px-4 py-2">
                        <span className="num text-[11px] text-foreground">{row.symbol}</span>
                        <span className="ml-2 text-[11px] text-muted">{row.name}</span>
                      </td>
                      <td className="px-4 py-2 text-[11px] text-muted">{row.board ?? "—"}</td>
                      <td className="px-4 py-2 text-[11px] text-muted">{row.exchange}</td>
                    </tr>
                  ))}
                  {(catalogQuery.data?.instruments.length ?? 0) === 0 ? (
                    <tr>
                      <td colSpan={3} className="px-4 py-6 text-center text-[11px] text-faint">
                        {t("markets.catalog.empty")}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function MarketRow({ instrument, onOpen }: { instrument: InstrumentSummary; onOpen: () => void }) {
  const { t } = useI18n();
  const positive = instrument.quote.changePercent >= 0;
  const assetLabel = t(assetClassLabelKey(instrument.assetClass));
  return (
    <tr
      onClick={onOpen}
      className="group cursor-pointer border-t border-border/60 transition-colors hover:bg-panel/40"
    >
      <td className="px-4 py-3">
        <div className="flex items-center gap-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/80 bg-panel/50 font-mono text-[10px] text-muted">
            {instrument.symbol.slice(0, 2)}
          </span>
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-foreground transition-colors group-hover:text-accent">
              {instrument.symbol}
            </span>
            <span className="block truncate text-[11px] text-faint">{instrument.name}</span>
          </span>
        </div>
      </td>
      <td className="px-4 py-3">
        <span className="rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted">
          {instrument.sector ?? assetLabel}
        </span>
      </td>
      <td className="num px-4 py-3 text-right text-[13px] text-foreground">
        {formatPrice(instrument.quote.price, instrument.currency)}
      </td>
      <td
        className={cn("num px-4 py-3 text-right text-[13px]", positive ? "text-up" : "text-down")}
      >
        {formatPercent(instrument.quote.changePercent)}
      </td>
      <td className="num px-4 py-3 text-right text-[12px] text-muted">
        {formatVolume(instrument.quote.volume)}
      </td>
      <td className="hidden px-4 py-3 lg:table-cell">
        <div className="ml-auto h-8 w-24">
          <Sparkline values={instrument.sparkline} positive={positive} />{" "}
        </div>
      </td>
    </tr>
  );
}

function SortableHeader({
  label,
  active,
  direction,
  onClick,
  align = "right",
}: {
  label: string;
  active: boolean;
  direction: "asc" | "desc";
  onClick: () => void;
  align?: "left" | "right";
}) {
  const Icon = active ? (direction === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <th className={cn("px-4 py-3 font-medium", align === "right" ? "text-right" : "text-left")}>
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "inline-flex items-center gap-1 transition-colors hover:text-foreground",
          active && "text-foreground",
        )}
      >
        {label}
        <Icon className="size-3" />
      </button>
    </th>
  );
}

function compare(
  a: InstrumentSummary,
  b: InstrumentSummary,
  key: SortKey,
  direction: "asc" | "desc",
): number {
  const sign = direction === "asc" ? 1 : -1;
  switch (key) {
    case "symbol":
      return a.symbol.localeCompare(b.symbol) * sign;
    case "price":
      return (a.quote.price - b.quote.price) * sign;
    case "volume":
      return (a.quote.volume - b.quote.volume) * sign;
    case "changePercent":
      return (a.quote.changePercent - b.quote.changePercent) * sign;
  }
}
