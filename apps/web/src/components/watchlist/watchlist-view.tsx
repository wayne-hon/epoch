"use client";

import { formatCompact, formatPercent, formatPrice } from "@epoch/core";
import { cn } from "@epoch/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  MoveRight,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Sparkline } from "@/components/charts/sparkline";
import { quoteToneClass } from "@/components/symbol/tone";
import { ErrorState } from "@/components/ui/error-state";
import { formatRatio } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { MAX_BATCH_SYMBOLS, type QuoteSnapshot, useLivePolling } from "@/lib/live";
import {
  instrumentsQuery,
  marketMapQuery,
  marketSparklineQuery,
  marketTreemapQuery,
  quotesQuery,
  watchlistsQuery,
} from "@/lib/queries";
import { AddSymbolControl } from "./add-symbol-control";
import { ChartArea } from "./chart-area";
import { FadeIn, TableSkeleton } from "./loading";
import {
  buildWatchlistRows,
  type ChartPanelRef,
  chunkSymbols,
  closeChartPanel,
  createLocalGroup,
  deleteWatchlistGroup,
  freshestVendorClock,
  groupStats,
  moveWatchlistSymbol,
  nextWatchlistSort,
  openChartPanel,
  type PanelLayout,
  renameWatchlistGroup,
  resolveWatchlistGroups,
  sortWatchlistRows,
  sparklineToneFlag,
  type WatchlistGroup,
  type WatchlistSort,
  type WatchlistSortKey,
  type WatchlistSymbolRow,
  watchlistSymbols,
} from "./model";
import { useLocalWatchlist } from "./use-local-watchlist";

/** Stored daily closes drawn in the trend column. */
const TREND_POINTS = 40;
/** Per-symbol metadata lookups are capped; 24 covers every seeded watchlist. */
const META_LOOKUP_LIMIT = 24;
const DEFAULT_PANEL_PCT = 46;
const MIN_PANEL_PCT = 30;
const MAX_PANEL_PCT = 65;
/** Shared empty set; the collapse state is always replaced, never mutated. */
const EMPTY_COLLAPSED = new Set<string>();

/**
 * One grid track set shared by the header and every instrument row.
 *
 * The number of tracks changes at each breakpoint *and* exactly matches the
 * number of visible cells: 3 on phones (symbol / last / change), 4 from `sm`
 * (trend appears), 5 from `md` (turnover amount appears) and 6 from `xl`
 * (turnover rate appears). That keeps the table aligned without a horizontal
 * scrollbar at any width.
 */
const ROW_GRID =
  "grid grid-cols-[minmax(0,1fr)_64px_64px] items-center gap-x-1 sm:grid-cols-[minmax(0,1fr)_64px_68px_68px] md:grid-cols-[minmax(0,1fr)_64px_68px_68px_84px] xl:grid-cols-[minmax(0,1fr)_64px_68px_68px_84px_60px]";

/**
 * Grouped watchlist page.
 *
 * Layout: a left group table (group header rows carry the aggregate statistics,
 * constituent rows carry trend/last/change/turnover) and a right-hand comparison
 * area holding up to four charts. Data honesty rules:
 *
 * - the group structure is the server list plus a local overlay (the API has no
 *   group CRUD), persisted in `localStorage` and labelled as local;
 * - the trend column draws the stored daily closes the sparkline route publishes
 *   (`近 40 个交易日`), never an invented intraday tape;
 * - turnover rate is derived from traded shares over shares outstanding and the
 *   header says so; missing inputs render 暂无 instead of 0;
 * - a quote the batch route did not answer falls back to the cached treemap tile
 *   and the row says 缓存 with the snapshot date.
 */
export function WatchlistView() {
  const { t } = useI18n();
  const local = useLocalWatchlist();

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => EMPTY_COLLAPSED);
  const [sort, setSort] = useState<WatchlistSort | null>(null);
  const [creating, setCreating] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [moveSymbol, setMoveSymbol] = useState<string | null>(null);
  const [panels, setPanels] = useState<ChartPanelRef[]>([]);
  const [layout, setLayout] = useState<PanelLayout>("rows");
  const [panelPct, setPanelPct] = useState(DEFAULT_PANEL_PCT);
  const [dragging, setDragging] = useState(false);
  const [mobileCharts, setMobileCharts] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);

  /* The chart layer is a phone-only overlay. Mounting it behind `lg:hidden`
     would run a second set of candle queries and chart canvases on the desktop,
     so the breakpoint is tracked in state and the overlay is only rendered when
     it can actually be shown. */
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1023px)");
    const update = () => setIsMobile(query.matches);
    update();
    query.addEventListener("change", update);

    return () => query.removeEventListener("change", update);
  }, []);

  const watchlists = useQuery(watchlistsQuery);
  const groups = useMemo(
    () => resolveWatchlistGroups(watchlists.data?.watchlists ?? [], local.state),
    [watchlists.data, local.state],
  );
  const symbols = useMemo(() => watchlistSymbols(groups), [groups]);
  const polling = useLivePolling("quote", "cn");
  const chunks = useMemo(() => chunkSymbols(symbols, MAX_BATCH_SYMBOLS), [symbols]);

  const quoteQueries = useQueries({
    queries: chunks.map((chunk) =>
      quotesQuery(chunk, {
        enabled: polling.visible,
        refetchInterval: polling.polling ? polling.refetchInterval : false,
        staleTime: 3_000,
      }),
    ),
  });
  const trendQueries = useQueries({
    queries: chunks.map((chunk) =>
      marketSparklineQuery(chunk, TREND_POINTS, {
        staleTime: 60_000,
        enabled: polling.visible,
        refetchInterval: polling.polling ? 60_000 : false,
      }),
    ),
  });
  const treemap = useQuery({
    ...marketTreemapQuery("watchlist", 60, {
      staleTime: 30_000,
      enabled: polling.visible,
      refetchInterval: polling.polling ? 30_000 : false,
    }),
    retry: 1,
  });

  /* Names and shares outstanding are per-symbol static metadata. Only the
     expanded groups are looked up, capped, and the result is cached for five
     minutes: this is a local DB read, not an upstream fan-out. */
  const expandedSymbols = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const group of groups) {
      if (collapsed.has(group.id)) continue;
      for (const symbol of group.symbols) {
        if (seen.has(symbol)) continue;
        seen.add(symbol);
        list.push(symbol);
      }
    }
    return list.slice(0, META_LOOKUP_LIMIT);
  }, [groups, collapsed]);
  const metaQueries = useQueries({
    queries: expandedSymbols.map((symbol) => ({
      ...instrumentsQuery({ q: symbol, limit: 1 }),
      enabled: local.hydrated,
      staleTime: 300_000,
    })),
  });

  const quotes = useMemo(() => {
    const map = new Map<string, QuoteSnapshot>();
    for (const query of quoteQueries) {
      const block = query.data;
      if (block?.status !== "ok") continue;
      for (const quote of block.data.quotes) map.set(quote.symbol, quote);
    }
    return map;
  }, [quoteQueries]);

  const trends = useMemo(() => {
    const map = new Map<string, readonly number[]>();
    for (const query of trendQueries) {
      const block = query.data;
      if (block?.status !== "ok") continue;
      for (const series of block.data.series) map.set(series.symbol, series.points);
    }
    return map;
  }, [trendQueries]);

  const tiles = useMemo(() => {
    const map = new Map<string, { name: string; price: number | null; changePercent: number }>();
    const block = treemap.data;
    if (block?.status === "ok") {
      for (const group of block.data.groups) {
        for (const node of group.nodes) map.set(node.symbol, node);
      }
    }
    return map;
  }, [treemap.data]);

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const [symbol, node] of tiles) map.set(symbol, node.name);
    for (const query of metaQueries) {
      const instrument = query.data?.instruments?.[0];
      if (instrument) map.set(instrument.symbol, instrument.name);
    }
    return map;
  }, [tiles, metaQueries]);

  const shares = useMemo(() => {
    const map = new Map<string, number | null>();
    expandedSymbols.forEach((symbol, index) => {
      const instrument = metaQueries[index]?.data?.instruments?.[0];
      map.set(symbol, instrument?.sharesOutstanding ?? null);
    });
    return map;
  }, [expandedSymbols, metaQueries]);

  const rows = useMemo(
    () =>
      buildWatchlistRows({
        symbols,
        quotes,
        names,
        tiles,
        trends,
        shares,
      }),
    [symbols, quotes, names, tiles, trends, shares],
  );
  const rowsBySymbol = useMemo(() => new Map(rows.map((row) => [row.symbol, row])), [rows]);
  const quoteClock = useMemo(() => freshestVendorClock([...quotes.values()]), [quotes]);
  const cachedCount = rows.filter((row) => row.cached).length;
  const treemapAsOf =
    treemap.data?.status === "ok" && treemap.data.data.asOf
      ? treemap.data.data.asOf.slice(0, 10)
      : null;

  const toggleGroup = useCallback((id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const saveRename = useCallback(() => {
    if (!editingId) return;
    local.setState(renameWatchlistGroup(local.state, editingId, nameDraft));
    setEditingId(null);
  }, [editingId, local, nameDraft]);

  const saveCreate = useCallback(() => {
    if (!newGroupName.trim()) return;
    local.setState(createLocalGroup(local.state, newGroupName));
    setNewGroupName("");
    setCreating(false);
  }, [local, newGroupName]);

  const removeGroup = useCallback(
    (id: string) => {
      local.setState(deleteWatchlistGroup(local.state, id));
      setPendingDelete(null);
    },
    [local],
  );

  const moveRow = useCallback(
    (symbol: string, targetId: string | null) => {
      local.setState(moveWatchlistSymbol(local.state, symbol, targetId));
      setMoveSymbol(null);
    },
    [local],
  );

  const togglePanel = useCallback(
    (row: WatchlistSymbolRow) => {
      const isOpen = panels.some((panel) => panel.symbol === row.symbol);
      if (!isOpen && isMobile) setMobileCharts(true);
      setPanels((current) =>
        isOpen
          ? closeChartPanel(current, row.symbol)
          : openChartPanel(current, { symbol: row.symbol, name: row.name, period: "1d" }),
      );
    },
    [panels, isMobile],
  );

  const refreshAll = useCallback(() => {
    void watchlists.refetch();
    void treemap.refetch();
    for (const query of quoteQueries) void query.refetch();
  }, [watchlists, treemap, quoteQueries]);

  /* Splitter drag: the panel keeps a percentage width, clamped so neither side
     can collapse to zero. Pointer events are handled on `window` so a fast drag
     that leaves the 6 px handle does not stick. */
  const startDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const container = splitRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const move = (moveEvent: PointerEvent) => {
      const next = ((rect.right - moveEvent.clientX) / rect.width) * 100;
      setPanelPct(Math.min(MAX_PANEL_PCT, Math.max(MIN_PANEL_PCT, next)));
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      setDragging(false);
    };
    setDragging(true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  }, []);

  const nudgePanel = useCallback((delta: number) => {
    setPanelPct((current) => Math.min(MAX_PANEL_PCT, Math.max(MIN_PANEL_PCT, current + delta)));
  }, []);

  const sortBy = useCallback((key: WatchlistSortKey) => {
    setSort((current) => nextWatchlistSort(current, key));
  }, []);

  const groupsWithRows = useMemo(
    () =>
      groups.map((group) => ({
        group,
        rows: sortWatchlistRows(
          group.symbols
            .map((symbol) => rowsBySymbol.get(symbol))
            .filter((row): row is WatchlistSymbolRow => row !== undefined),
          sort,
        ),
      })),
    [groups, rowsBySymbol, sort],
  );

  const pending = watchlists.isPending || !local.hydrated;
  /**
   * Header cells mirror the row grid exactly: one definition per column with the
   * same responsive visibility class the body cell uses, so the track count and
   * the visible cell count always agree.
   */
  const columns: Array<{
    id: string;
    label: string;
    sortKey?: WatchlistSortKey;
    className?: string;
    hint?: string;
  }> = [
    { id: "instrument", label: t("watchlist.col.instrument") },
    {
      id: "trend",
      label: t("watchlist.col.trend"),
      className: "hidden sm:block",
      hint: t("watchlist.col.trendHint", { points: TREND_POINTS }),
    },
    { id: "price", label: t("watchlist.col.last"), sortKey: "price", className: "text-right" },
    {
      id: "change",
      label: t("watchlist.col.change"),
      sortKey: "change",
      className: "text-right",
    },
    {
      id: "amount",
      label: t("watchlist.col.amount"),
      sortKey: "amount",
      className: "hidden text-right md:block",
    },
    {
      id: "turnover",
      label: t("watchlist.col.turnover"),
      sortKey: "turnover",
      className: "hidden text-right xl:block",
      hint: t("watchlist.col.turnoverHint"),
    },
  ];

  const marketMap = useQuery(marketMapQuery("cn", { limit: 300, staleTime: 60_000 }));
  const floatSharesFor = useMemo(() => {
    const data = marketMap.data?.status === "ok" ? marketMap.data.data : null;
    const bySymbol = new Map<string, number | null>();
    for (const group of data?.groups ?? []) {
      for (const node of group.nodes) {
        const price = typeof node.price === "number" ? node.price : null;
        const cap = node.floatMarketCap ?? node.marketCap ?? null;
        bySymbol.set(node.symbol, price !== null && price > 0 && cap !== null ? cap / price : null);
      }
    }
    return (symbol: string): number | null => bySymbol.get(symbol) ?? null;
  }, [marketMap.data]);

  return (
    <div className="flex min-h-0 w-full flex-col gap-1.5 p-1.5 lg:h-[calc(100dvh-93px)] min-[1366px]:h-[calc(100dvh-57px)]">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h1 className="text-sm font-medium text-foreground">{t("watchlist.title")}</h1>
        {quoteClock ? (
          <span className="num text-[10px] text-faint">
            {t("watchlist.asOf", { time: quoteClock })}
          </span>
        ) : null}
        {cachedCount > 0 && treemapAsOf ? (
          <span className="text-[10px] text-faint" title={t("watchlist.col.turnoverHint")}>
            {t("watchlist.source.cached")} {treemapAsOf}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={refreshAll}
            aria-label={t("watchlist.refresh")}
            className="inline-flex items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
          >
            <RefreshCw className="size-3" aria-hidden />
            {t("watchlist.refresh")}
          </button>
          <button
            type="button"
            onClick={() => {
              setCreating(true);
              setNewGroupName("");
            }}
            className="inline-flex items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
          >
            <Plus className="size-3" aria-hidden />
            {t("watchlist.group.new")}
          </button>
          <AddSymbolControl
            groups={groups}
            local={local}
            pending={pending}
            onAdded={(id) =>
              setCollapsed((previous) => {
                const next = new Set(previous);
                next.delete(id);
                return next;
              })
            }
          />
        </div>
      </div>

      {creating ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-lg border border-border/80 bg-surface/40 px-2 py-1">
          <input
            value={newGroupName}
            onChange={(event) => setNewGroupName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") saveCreate();
              if (event.key === "Escape") setCreating(false);
            }}
            placeholder={t("watchlist.group.newPlaceholder")}
            aria-label={t("watchlist.group.namePlaceholder")}
            className="min-w-0 flex-1 rounded border border-border/70 bg-background px-2 py-1 text-[11px] text-foreground outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={saveCreate}
            className="rounded border border-accent/60 px-2 py-1 text-[10px] text-accent transition-colors hover:bg-accent/10"
          >
            {t("watchlist.group.create")}
          </button>
          <button
            type="button"
            onClick={() => setCreating(false)}
            className="rounded border border-border/70 px-2 py-1 text-[10px] text-muted transition-colors hover:text-foreground"
          >
            {t("watchlist.group.cancel")}
          </button>
        </div>
      ) : null}

      <FadeIn className="flex min-h-0 flex-1 flex-col">
        <div ref={splitRef} className="flex min-h-0 flex-1 flex-col gap-1.5 lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border/80 bg-surface/40">
            <div
              className={cn(
                ROW_GRID,
                "shrink-0 border-b border-border/60 px-2 py-1 text-[9px] uppercase tracking-[0.08em] text-faint",
              )}
            >
              {columns.map((column) => (
                <div
                  key={column.id}
                  className={cn("min-w-0", column.className)}
                  title={column.hint}
                >
                  {column.sortKey ? (
                    <button
                      type="button"
                      onClick={() => sortBy(column.sortKey as WatchlistSortKey)}
                      aria-label={`${column.label} ${
                        sort?.key === column.sortKey
                          ? t(
                              sort.direction === "asc"
                                ? "watchlist.sort.asc"
                                : "watchlist.sort.desc",
                            )
                          : ""
                      }`.trim()}
                      className="inline-flex items-center gap-0.5 text-left transition-colors hover:text-foreground"
                    >
                      {column.label}
                      {sort?.key === column.sortKey ? (
                        sort.direction === "asc" ? (
                          <ArrowUp className="size-2.5" aria-hidden />
                        ) : (
                          <ArrowDown className="size-2.5" aria-hidden />
                        )
                      ) : null}
                    </button>
                  ) : (
                    <span className="block truncate">{column.label}</span>
                  )}
                </div>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
              {pending ? (
                <TableSkeleton rows={8} />
              ) : watchlists.isError && !groups.length ? (
                <div className="p-3">
                  <ErrorState error={watchlists.error} onRetry={() => void watchlists.refetch()} />
                </div>
              ) : groupsWithRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-1 p-6 text-center">
                  <p className="text-[11px] text-muted">{t("watchlist.empty")}</p>
                  <p className="text-[10px] text-faint">{t("watchlist.emptyHint")}</p>
                </div>
              ) : (
                groupsWithRows.map(({ group, rows: groupRows }) => (
                  <GroupBlock
                    key={group.id}
                    group={group}
                    rows={groupRows}
                    allGroups={groups}
                    stats={groupStats(groupRows)}
                    collapsed={collapsed.has(group.id)}
                    editing={editingId === group.id}
                    nameDraft={nameDraft}
                    pendingDelete={pendingDelete === group.id}
                    moveSymbol={moveSymbol}
                    openSymbols={panels.map((panel) => panel.symbol)}
                    onToggle={() => toggleGroup(group.id)}
                    onStartRename={() => {
                      setEditingId(group.id);
                      setNameDraft(group.name);
                    }}
                    onNameDraft={setNameDraft}
                    onSaveRename={saveRename}
                    onCancelRename={() => setEditingId(null)}
                    onAskDelete={() => setPendingDelete(group.id)}
                    onConfirmDelete={() => removeGroup(group.id)}
                    onCancelDelete={() => setPendingDelete(null)}
                    onOpenRow={togglePanel}
                    onToggleMove={(symbol) =>
                      setMoveSymbol((current) => (current === symbol ? null : symbol))
                    }
                    onMove={moveRow}
                  />
                ))
              )}
            </div>
            <p className="shrink-0 border-t border-border/50 px-2 py-[3px] text-[9px] text-faint">
              {t("watchlist.localNote")}
            </p>
          </div>

          {/* biome-ignore lint/a11y/useSemanticElements: an interactive resize handle is not a thematic break; `role="separator"` with value bounds is the ARIA window splitter pattern. */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("watchlist.resize")}
            aria-valuenow={Math.round(panelPct)}
            aria-valuemin={MIN_PANEL_PCT}
            aria-valuemax={MAX_PANEL_PCT}
            tabIndex={0}
            onPointerDown={startDrag}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") nudgePanel(2);
              if (event.key === "ArrowRight") nudgePanel(-2);
            }}
            className={cn(
              "hidden w-1.5 shrink-0 cursor-col-resize items-center justify-center rounded-full transition-colors lg:flex",
              dragging ? "bg-accent/60" : "bg-border/40 hover:bg-border-strong",
            )}
            title={t("watchlist.resize")}
          >
            <GripVertical className="size-3 text-faint" aria-hidden />
          </div>

          <div
            className="hidden min-h-0 flex-col lg:flex"
            style={{ width: `${panelPct}%` }}
            data-watchlist-charts
          >
            <ChartArea
              className="min-h-0 flex-1"
              panels={panels}
              layout={layout}
              onLayoutChange={setLayout}
              onClose={(symbol) => setPanels((current) => closeChartPanel(current, symbol))}
              onCloseAll={() => setPanels([])}
              floatSharesFor={floatSharesFor}
            />
          </div>
        </div>
      </FadeIn>

      {isMobile && panels.length > 0 && !mobileCharts ? (
        <button
          type="button"
          onClick={() => setMobileCharts(true)}
          className="fixed bottom-3 right-3 z-40 rounded-full border border-border/80 bg-panel px-3 py-2 text-[11px] font-medium text-foreground shadow-lg lg:hidden"
        >
          {t("watchlist.mobile.openCharts", { count: panels.length })}
        </button>
      ) : null}

      {isMobile && mobileCharts && panels.length > 0 ? (
        <div
          className="fixed inset-0 z-50 flex flex-col gap-1.5 bg-background p-1.5 lg:hidden"
          data-chart-overlay
        >
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileCharts(false)}
              className="inline-flex items-center gap-1 rounded border border-border/70 px-1.5 py-1 text-[10px] text-muted"
            >
              <ChevronLeft className="size-3" aria-hidden />
              {t("watchlist.mobile.back")}
            </button>
            <span className="ml-auto text-[10px] text-faint">
              {t("watchlist.mobile.openCharts", { count: panels.length })}
            </span>
            <button
              type="button"
              onClick={() => {
                setPanels([]);
                setMobileCharts(false);
              }}
              aria-label={t("watchlist.chart.closeAll")}
              className="rounded border border-border/70 p-1 text-muted"
            >
              <X className="size-3" aria-hidden />
            </button>
          </div>
          <ChartArea
            className="min-h-0 flex-1"
            panels={panels}
            layout="rows"
            onLayoutChange={setLayout}
            onClose={(symbol) => {
              setPanels((current) => {
                const next = closeChartPanel(current, symbol);
                if (next.length === 0) setMobileCharts(false);
                return next;
              });
            }}
            onCloseAll={() => {
              setPanels([]);
              setMobileCharts(false);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/** One group header plus its constituent rows. */
function GroupBlock({
  group,
  rows,
  allGroups,
  stats,
  collapsed,
  editing,
  nameDraft,
  pendingDelete,
  moveSymbol,
  openSymbols,
  onToggle,
  onStartRename,
  onNameDraft,
  onSaveRename,
  onCancelRename,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
  onOpenRow,
  onToggleMove,
  onMove,
}: {
  group: WatchlistGroup;
  rows: readonly WatchlistSymbolRow[];
  allGroups: readonly WatchlistGroup[];
  stats: ReturnType<typeof groupStats>;
  collapsed: boolean;
  editing: boolean;
  nameDraft: string;
  pendingDelete: boolean;
  moveSymbol: string | null;
  openSymbols: readonly string[];
  onToggle: () => void;
  onStartRename: () => void;
  onNameDraft: (value: string) => void;
  onSaveRename: () => void;
  onCancelRename: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onOpenRow: (row: WatchlistSymbolRow) => void;
  onToggleMove: (symbol: string) => void;
  onMove: (symbol: string, targetId: string | null) => void;
}) {
  const { t } = useI18n();
  const avgTone =
    stats.avgChangePercent === null ? "text-faint" : quoteToneClass(stats.avgChangePercent);

  return (
    <div className="border-b border-border/40 last:border-b-0" data-watchlist-group={group.id}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 bg-panel/25 px-2 py-1">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          className="inline-flex items-center gap-1 text-left"
        >
          {collapsed ? (
            <ChevronRight className="size-3 text-faint" aria-hidden />
          ) : (
            <ChevronDown className="size-3 text-faint" aria-hidden />
          )}
          <span className="sr-only">{t("watchlist.group.members", { count: stats.count })}</span>
        </button>

        {editing ? (
          <div className="flex min-w-0 items-center gap-1">
            <input
              value={nameDraft}
              onChange={(event) => onNameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") onSaveRename();
                if (event.key === "Escape") onCancelRename();
              }}
              aria-label={t("watchlist.group.rename")}
              className="min-w-0 rounded border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-foreground outline-none focus:border-accent"
            />
            <button
              type="button"
              onClick={onSaveRename}
              className="rounded border border-accent/60 px-1.5 py-0.5 text-[9px] text-accent"
            >
              {t("watchlist.group.save")}
            </button>
            <button
              type="button"
              onClick={onCancelRename}
              className="rounded border border-border/70 px-1.5 py-0.5 text-[9px] text-muted"
            >
              {t("watchlist.group.cancel")}
            </button>
          </div>
        ) : (
          <span className="max-w-[40%] truncate text-[11px] font-medium text-foreground">
            {group.name}
          </span>
        )}

        <span className="rounded border border-border/60 px-1 text-[8px] uppercase tracking-wide text-faint">
          {group.source === "local"
            ? t("watchlist.group.local")
            : group.isFeatured
              ? t("watchlist.group.featured")
              : null}
        </span>
        <span className="num text-[9px] text-faint" data-watchlist-stats>
          {t("watchlist.group.members", { count: stats.count })}
        </span>
        <span className={cn("num text-[10px]", avgTone)}>
          {stats.avgChangePercent === null
            ? t("watchlist.row.unavailable")
            : t("watchlist.group.avg", { value: formatPercent(stats.avgChangePercent) })}
        </span>
        <span className="num text-[9px] text-muted">
          {t("watchlist.group.upDown", { up: stats.up, down: stats.down, flat: stats.flat })}
        </span>
        <span className="num hidden text-[9px] text-faint sm:inline">
          {stats.totalAmount === null
            ? t("watchlist.row.unavailable")
            : t("watchlist.group.amount", { value: formatCompact(stats.totalAmount, "CNY") })}
        </span>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {pendingDelete ? (
            <>
              <button
                type="button"
                onClick={onConfirmDelete}
                className="rounded border border-down/60 px-1.5 py-0.5 text-[9px] text-down"
              >
                {t("watchlist.group.deleteConfirm")}
              </button>
              <button
                type="button"
                onClick={onCancelDelete}
                className="rounded border border-border/70 px-1.5 py-0.5 text-[9px] text-muted"
              >
                {t("watchlist.group.cancel")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onStartRename}
                aria-label={`${t("watchlist.group.rename")}: ${group.name}`}
                className="rounded p-0.5 text-faint transition-colors hover:text-foreground"
              >
                <Pencil className="size-3" aria-hidden />
              </button>
              <button
                type="button"
                onClick={onAskDelete}
                aria-label={`${t("watchlist.group.delete")}: ${group.name}`}
                className="rounded p-0.5 text-faint transition-colors hover:text-down"
              >
                <Trash2 className="size-3" aria-hidden />
              </button>
            </>
          )}
        </div>
      </div>

      {collapsed ? null : rows.length === 0 ? (
        <p className="px-3 py-2 text-[10px] text-faint">{t("watchlist.group.empty")}</p>
      ) : (
        rows.map((row) => (
          <WatchlistRowView
            key={`${group.id}:${row.symbol}`}
            row={row}
            groupId={group.id}
            groups={allGroups}
            open={openSymbols.includes(row.symbol)}
            moveOpen={moveSymbol === row.symbol}
            onOpen={() => onOpenRow(row)}
            onToggleMove={() => onToggleMove(row.symbol)}
            onMove={(targetId) => onMove(row.symbol, targetId)}
          />
        ))
      )}
    </div>
  );
}

/** One constituent row with the inline move menu. */
function WatchlistRowView({
  row,
  groupId,
  groups,
  open,
  moveOpen,
  onOpen,
  onToggleMove,
  onMove,
}: {
  row: WatchlistSymbolRow;
  groupId: string;
  groups: readonly WatchlistGroup[];
  open: boolean;
  moveOpen: boolean;
  onOpen: () => void;
  onToggleMove: () => void;
  onMove: (targetId: string | null) => void;
}) {
  const { t } = useI18n();
  const changeTone = row.changePercent === null ? "text-faint" : quoteToneClass(row.changePercent);
  const targets = groups.filter((group) => group.id !== groupId);

  return (
    <div
      className={cn("border-b border-border/20 last:border-b-0", open && "bg-panel/30")}
      data-watchlist-row={row.symbol}
    >
      <div className={cn(ROW_GRID, "px-2 py-1 transition-colors hover:bg-panel/25")}>
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={onOpen}
            title={open ? t("watchlist.row.chartOpen") : t("watchlist.row.openChart")}
            className="flex min-w-0 items-baseline gap-1 text-left"
          >
            <span className="truncate text-[11px] font-medium text-foreground">{row.name}</span>
            <span className="num shrink-0 text-[9px] text-faint">{row.symbol}</span>
            {open ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent" />
            ) : null}
          </button>
          <button
            type="button"
            onClick={onToggleMove}
            aria-expanded={moveOpen}
            aria-label={`${t("watchlist.row.move")}: ${row.name}`}
            className="ml-auto shrink-0 rounded p-0.5 text-faint transition-colors hover:text-foreground"
          >
            <MoveRight className="size-3" aria-hidden />
          </button>
        </div>

        <div className="hidden h-4 items-center sm:flex">
          {row.trend.length >= 2 ? (
            <Sparkline
              values={[...row.trend]}
              positive={sparklineToneFlag(row.trend)}
              ariaLabel={t("watchlist.col.trend")}
            />
          ) : (
            <span className="text-[9px] text-faint">{t("watchlist.row.unavailable")}</span>
          )}
        </div>

        <div className="num text-right text-[11px] text-foreground">
          {row.price === null
            ? t("watchlist.row.unavailable")
            : formatPrice(row.price, row.currency)}
        </div>

        <div className={cn("num text-right text-[11px]", changeTone)}>
          {row.changePercent === null
            ? t("watchlist.row.unavailable")
            : formatPercent(row.changePercent)}
        </div>

        <div className="num hidden text-right text-[10px] text-muted md:block">
          {row.amount === null ? t("watchlist.row.unavailable") : formatCompact(row.amount, "CNY")}
        </div>

        <div className="num hidden text-right text-[10px] text-muted xl:block">
          {row.turnoverRate === null
            ? t("watchlist.row.unavailable")
            : formatRatio(row.turnoverRate, 2)}
        </div>
      </div>

      {moveOpen ? (
        <div className="flex flex-wrap items-center gap-1 px-2 pb-1.5 pl-5">
          <span className="text-[9px] text-faint">{t("watchlist.row.move")}:</span>
          {targets.map((group) => (
            <button
              key={group.id}
              type="button"
              onClick={() => onMove(group.id)}
              className="rounded border border-border/70 px-1.5 py-0.5 text-[9px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
            >
              {group.name}
            </button>
          ))}
          <button
            type="button"
            onClick={() => onMove(null)}
            className="rounded border border-down/50 px-1.5 py-0.5 text-[9px] text-down transition-colors hover:bg-down/10"
          >
            {t("watchlist.row.moveOut")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
