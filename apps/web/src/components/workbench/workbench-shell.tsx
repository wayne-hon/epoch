"use client";

import type { AssetClass, MarketOverview } from "@epoch/core";
import { cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Bot,
  CalendarDays,
  CandlestickChart,
  FlaskConical,
  type LucideIcon,
  PanelRightOpen,
  Radar,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import {
  buildWorkbenchRows,
  DEFAULT_WORKBENCH_SORT,
  filterWorkbenchRows,
  type RefreshCadence,
  sortWorkbenchRows,
  type WorkbenchRow,
  type WorkbenchSort,
  type WorkbenchView,
  workbenchOverviewQuery,
  workbenchUniverseQuery,
} from "@/lib/workbench";
import { HypothesisPanel } from "./hypothesis-panel";
import { Inspector, InspectorSkeleton } from "./inspector";
import { SignalTable, SignalTableSkeleton } from "./signal-table";
import { WorkbenchToolbar } from "./toolbar";

const RAIL_ITEMS: ReadonlyArray<{ href: string; icon: LucideIcon; key: TranslationKey }> = [
  { href: "/workbench", icon: Radar, key: "workbench.rail.signals" },
  { href: "/", icon: Activity, key: "workbench.rail.overview" },
  { href: "/markets", icon: CandlestickChart, key: "workbench.rail.markets" },
  { href: "/daily", icon: CalendarDays, key: "nav.daily" },
  { href: "/research", icon: FlaskConical, key: "workbench.rail.research" },
  { href: "/validation", icon: ShieldCheck, key: "workbench.rail.validation" },
  { href: "/agent", icon: Bot, key: "workbench.rail.agent" },
];

const SESSION_DOT: Record<MarketOverview["session"]["status"], string> = {
  open: "bg-up",
  pre: "bg-warning",
  post: "bg-warning",
  closed: "bg-faint",
};

/**
 * Research workbench: icon rail + dense signal table + sticky inspector.
 *
 * Layout follows the terminal shape from `docs/design/quant-os.md` (§5.4): the rail and
 * inspector are desktop-only, while phones get a bottom sheet for the selected
 * instrument and keep the table inside its own horizontal scroll container so
 * the document itself never overflows.
 */
export function WorkbenchShell() {
  const router = useRouter();
  const pathname = usePathname();
  const { formatDate, t } = useI18n();

  const [market, setMarket] = useState("cn");
  const [view, setView] = useState<WorkbenchView>("all");
  const [assetClass, setAssetClass] = useState<AssetClass | "all">("all");
  const [query, setQuery] = useState("");
  const [cadence, setCadence] = useState<RefreshCadence>("30s");
  const [sort, setSort] = useState<WorkbenchSort>(DEFAULT_WORKBENCH_SORT);
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const universe = useQuery({ ...workbenchUniverseQuery(market, cadence) });
  const overview = useQuery({ ...workbenchOverviewQuery(market, cadence) });

  const rows = useMemo(() => buildWorkbenchRows(universe.data?.instruments ?? []), [universe.data]);

  const visibleRows = useMemo(() => {
    const filtered = filterWorkbenchRows(rows, { query, assetClass, view });
    return sortWorkbenchRows(filtered, sort);
  }, [rows, query, assetClass, view, sort]);

  const selectedRow =
    visibleRows.find((row) => row.instrument.symbol === selectedSymbol) ?? visibleRows[0] ?? null;
  const resolvedSymbol = selectedRow?.instrument.symbol ?? null;

  const isFetching = universe.isFetching || overview.isFetching;

  useEffect(() => {
    if (!sheetOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSheetOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [sheetOpen]);

  // Terminal-style hotkeys: ↑/↓ move the selection, Enter opens the detail page.
  // They are global (like a trading terminal) but never steal keys from inputs.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;

      if (event.key === "Enter") {
        if (!resolvedSymbol || target?.closest("a, button")) return;
        event.preventDefault();
        router.push(`/symbols/${encodeURIComponent(resolvedSymbol)}`);
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      if (visibleRows.length === 0) return;
      event.preventDefault();
      const currentIndex = visibleRows.findIndex((row) => row.instrument.symbol === resolvedSymbol);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const base = currentIndex === -1 ? (step === 1 ? -1 : 0) : currentIndex;
      const nextIndex = Math.min(visibleRows.length - 1, Math.max(0, base + step));
      const next = visibleRows[nextIndex];
      if (next) setSelectedSymbol(next.instrument.symbol);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [resolvedSymbol, visibleRows, router]);

  // Keep the selected row visible when the hotkeys walk past the fold.
  useEffect(() => {
    if (!resolvedSymbol) return;
    document
      .querySelector<HTMLElement>('[data-workbench-row][data-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [resolvedSymbol]);

  function selectRow(row: WorkbenchRow) {
    setSelectedSymbol(row.instrument.symbol);
    setSheetOpen(true);
  }

  function openSymbol(symbol: string) {
    router.push(`/symbols/${encodeURIComponent(symbol)}`);
  }

  function clearFilters() {
    setView("all");
    setAssetClass("all");
    setQuery("");
  }

  const ready = universe.isSuccess;

  return (
    <div className="mx-auto w-full max-w-[110rem] px-3 pb-10 sm:px-5 lg:px-6">
      <div className="flex items-start gap-4">
        <WorkbenchRail pathname={pathname} />

        <div className="min-w-0 flex-1">
          <header className="flex flex-wrap items-end justify-between gap-3 pb-3 pt-4">
            <div className="min-w-0">
              <div className="eyebrow">{t("workbench.eyebrow")}</div>
              <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                {t("workbench.title")}
              </h1>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                {t("workbench.subtitle")}
              </p>
            </div>
            <div className="flex items-center gap-2 text-[10px] text-muted">
              {overview.data ? (
                <>
                  <span className="flex items-center gap-1.5 rounded-full border border-border/70 bg-surface/40 px-2 py-0.5">
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        SESSION_DOT[overview.data.session.status],
                      )}
                      aria-hidden
                    />
                    {overview.data.session.label}
                  </span>
                  <span className="num text-faint">
                    {t("workbench.updated", { time: formatDate(overview.data.asOf) })}
                  </span>
                </>
              ) : (
                <Skeleton className="h-4 w-40" />
              )}
            </div>
          </header>

          <WorkbenchToolbar
            market={market}
            onMarketChange={setMarket}
            view={view}
            onViewChange={setView}
            assetClass={assetClass}
            onAssetClassChange={setAssetClass}
            query={query}
            onQueryChange={setQuery}
            cadence={cadence}
            onCadenceChange={setCadence}
            isFetching={isFetching}
            onRefresh={() => {
              void universe.refetch();
              void overview.refetch();
            }}
            shown={visibleRows.length}
            total={rows.length}
          />

          <div className="mt-3 flex items-start gap-4">
            <div className="min-w-0 flex-1 space-y-3">
              {universe.isError ? (
                <ErrorState
                  error={universe.error}
                  onRetry={() => {
                    void universe.refetch();
                    void overview.refetch();
                  }}
                />
              ) : universe.isPending ? (
                <SignalTableSkeleton />
              ) : (
                <SignalTable
                  rows={visibleRows}
                  selectedSymbol={resolvedSymbol}
                  onSelect={selectRow}
                  onOpen={openSymbol}
                  sort={sort}
                  onSortChange={setSort}
                  onClearFilters={clearFilters}
                />
              )}

              {ready ? (
                <HypothesisPanel
                  rows={visibleRows}
                  selectedSymbol={resolvedSymbol}
                  onSelect={selectRow}
                />
              ) : null}
            </div>

            {inspectorCollapsed ? (
              <button
                type="button"
                onClick={() => setInspectorCollapsed(false)}
                aria-label={t("workbench.inspector.expand")}
                title={t("workbench.inspector.expand")}
                className="sticky top-[4.5rem] hidden size-9 shrink-0 place-items-center rounded-lg border border-border/80 bg-surface/60 text-muted transition-colors hover:text-foreground lg:grid"
              >
                <PanelRightOpen className="size-4" />
              </button>
            ) : (
              <aside
                className="sticky top-[4.5rem] hidden w-[360px] shrink-0 self-start lg:block"
                aria-label={t("workbench.inspector.title")}
              >
                {universe.isPending ? (
                  <InspectorSkeleton />
                ) : (
                  <Inspector
                    row={selectedRow}
                    mode="panel"
                    onCollapse={() => setInspectorCollapsed(true)}
                  />
                )}
              </aside>
            )}
          </div>

          <StatusBar
            overview={overview.data}
            rowCount={visibleRows.length}
            total={rows.length}
            isLoading={universe.isPending}
          />
        </div>
      </div>

      {sheetOpen && selectedRow ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            type="button"
            aria-label={t("workbench.sheet.backdrop")}
            onClick={() => setSheetOpen(false)}
            className="absolute inset-0 bg-background/70 backdrop-blur-sm"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("workbench.inspector.title")}
            className="absolute inset-x-0 bottom-0 overflow-hidden rounded-t-2xl border-t border-border/80 bg-background shadow-2xl"
          >
            <Inspector row={selectedRow} mode="sheet" onClose={() => setSheetOpen(false)} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function WorkbenchRail({ pathname }: { pathname: string }) {
  const { t } = useI18n();
  return (
    <nav
      aria-label={t("workbench.rail.label")}
      className="sticky top-[4.5rem] mt-4 hidden h-[calc(100dvh-5.5rem)] w-11 shrink-0 flex-col items-center gap-1 rounded-xl border border-border/70 bg-surface/40 py-2 lg:flex"
    >
      {RAIL_ITEMS.map((item) => {
        const Icon = item.icon;
        const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-label={t(item.key)}
            title={t(item.key)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "grid size-8 place-items-center rounded-lg transition-colors",
              active
                ? "bg-panel text-foreground shadow-sm"
                : "text-faint hover:bg-panel/50 hover:text-foreground",
            )}
          >
            <Icon className="size-4" />
          </Link>
        );
      })}
    </nav>
  );
}

function StatusBar({
  overview,
  rowCount,
  total,
  isLoading,
}: {
  overview: MarketOverview | undefined;
  rowCount: number;
  total: number;
  isLoading: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-border/60 bg-surface/30 px-3 py-1.5 text-[10px] text-faint">
      {isLoading ? (
        <Skeleton className="h-2.5 w-40" />
      ) : overview ? (
        <>
          <span className="flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", SESSION_DOT[overview.session.status])} />
            {t("workbench.status.session")} · {overview.session.label}
          </span>
          <span className="num">
            {t("workbench.status.breadthValue", {
              advancing: overview.breadth.advancing,
              declining: overview.breadth.declining,
            })}
          </span>
          <span className="num">
            {t("workbench.status.tracked", { count: overview.totals.trackedInstruments })}
          </span>
        </>
      ) : (
        <span>—</span>
      )}
      <span className="num">{t("workbench.count", { shown: rowCount, total })}</span>
      <span className="ml-auto hidden items-center gap-3 md:flex">
        <span className="num">{t("workbench.status.latency")}</span>
        <span className="max-w-[42rem] truncate">{t("workbench.status.disclaimer")}</span>
      </span>
    </div>
  );
}
