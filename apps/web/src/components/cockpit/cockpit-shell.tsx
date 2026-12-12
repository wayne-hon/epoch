"use client";

import { Button, cn, Input } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { LiveBadge } from "@/components/ui/live-badge";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { useLivePolling } from "@/lib/live";
import { marketBoardsQuery, marketPoolsQuery } from "@/lib/queries";
import { BoardTable } from "./board-table";
import { COCKPIT_TABS, type CockpitTab } from "./helpers";
import { IndexStrip } from "./index-strip";
import { clampPoolDate, latestTradingDay, type PoolTab, shanghaiDateKey } from "./pool-model";
import { PoolSourceNote, PoolTable } from "./pool-table";
import { ReviewPanel } from "./review-panel";
import { CockpitTableSkeleton, CockpitUnavailable } from "./states";
import { StreakLadder } from "./streak-ladder";

const TAB_KEYS: Record<CockpitTab, TranslationKey> = {
  limitUp: "cockpit.tab.limitUp",
  broken: "cockpit.tab.broken",
  strong: "cockpit.tab.strong",
  streak: "cockpit.tab.streak",
  review: "cockpit.tab.review",
};

/** Cockpit tab → the vendor pool the API must be asked for. */
const POOL_BY_TAB: Partial<Record<CockpitTab, PoolTab>> = {
  limitUp: "limit_up",
  broken: "broken",
  strong: "strong",
};

/**
 * Cockpit: index strip + the three vendor pools (limit-up / broken / strong)
 * over a trading-date picker, with the derived daily-bar snapshot kept as a
 * labelled fallback and the streak ladder / review shell unchanged.
 *
 * Data flow:
 * - the pool views read `GET /api/v1/market/pools?pool=&date=` (Biying, 60 s
 *   server cache) and always render a source badge;
 * - when a pool cannot be read (route not deployed, non-trading date, upstream
 *   outage) the limit-up and broken views fall back to `marketBoardsQuery`,
 *   whose rows are derived from stored daily bars — the banner says so;
 * - the ladder and the page frame still read the board snapshot, so the page
 *   stays usable when either source is degraded.
 */
export function CockpitShell() {
  const { t } = useI18n();
  const router = useRouter();
  const [tab, setTab] = useState<CockpitTab>("limitUp");
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  /**
   * "Today" and the latest trading day are read after mount only: the server
   * render and the first hydration pass must agree, and a date derived from
   * `new Date()` on both sides can disagree right around midnight.
   */
  const [bounds, setBounds] = useState<{ today: string; latest: string } | null>(null);

  useEffect(() => {
    const now = new Date();
    setBounds({ today: shanghaiDateKey(now), latest: latestTradingDay(now) });
  }, []);

  const poll = useLivePolling("pools");
  const boardsPoll = useLivePolling("boards");
  const boards = useQuery(
    marketBoardsQuery("cn", {
      enabled: boardsPoll.visible,
      refetchInterval: boardsPoll.refetchInterval,
    }),
  );
  const snapshot = boards.data?.status === "ok" ? boards.data.data : null;

  const poolTab = POOL_BY_TAB[tab] ?? null;
  // Default to the most recent trading day; the picker can only move backwards.
  const activeDate = selectedDate ?? bounds?.latest ?? null;
  const pools = useQuery(
    marketPoolsQuery(poolTab ?? "limit_up", activeDate, {
      enabled: poll.visible && poolTab !== null && activeDate !== null,
      // A historical pool is frozen, so only the live date keeps polling.
      refetchInterval:
        poolTab !== null && activeDate !== null && activeDate === bounds?.latest
          ? poll.refetchInterval
          : false,
    }),
  );

  const poolBlock = poolTab !== null ? pools.data : undefined;
  const poolRows = poolBlock?.status === "ok" ? poolBlock.data.rows : null;
  const poolNote = poolBlock?.status === "unavailable" ? poolBlock.note : undefined;

  // Derived fallback: the board snapshot has a limit-up and a broken group, but
  // no "strong" rows — that pool simply has no daily-bar equivalent.
  const derivedRows =
    snapshot && tab === "limitUp"
      ? snapshot.limitUp
      : snapshot && tab === "broken"
        ? snapshot.broken
        : null;

  const openSymbol = (symbol: string) => router.push(`/symbols/${encodeURIComponent(symbol)}`);

  const reload = () => {
    void pools.refetch();
    void boards.refetch();
  };

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="eyebrow">{t("cockpit.eyebrow")}</div>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            {t("cockpit.title")}
          </h1>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
            {t("cockpit.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
          <label
            htmlFor="cockpit-date"
            className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-surface/40 px-2 py-0.5"
          >
            <span className="text-[10px] uppercase tracking-[0.14em] text-faint">
              {t("cockpit.date.label")}
            </span>
            <Input
              id="cockpit-date"
              type="date"
              value={activeDate ?? ""}
              max={bounds?.today}
              onChange={(event) => setSelectedDate(clampPoolDate(event.target.value))}
              aria-label={t("cockpit.date.label")}
              className="h-6 w-[8.5rem] border-0 bg-transparent px-0 text-[11px]"
            />
          </label>
          <LiveBadge
            asOf={poolTab !== null ? pools.dataUpdatedAt || undefined : snapshot?.asOf}
            showTime={false}
          />
          <Button variant="outline" size="sm" onClick={reload} aria-label={t("common.refresh")}>
            <RefreshCw
              className={cn("size-3.5", (pools.isFetching || boards.isFetching) && "animate-spin")}
            />
            {t("common.refresh")}
          </Button>
        </div>
      </header>

      <div className="mt-5">
        <IndexStrip />
      </div>

      <div className="mt-5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div
          role="tablist"
          aria-label={t("cockpit.tab.label")}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border/70 bg-surface/50 p-1"
        >
          {COCKPIT_TABS.map((key) => {
            const active = key === tab;
            return (
              <button
                key={key}
                id={`cockpit-tab-${key}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`cockpit-panel-${key}`}
                onClick={() => setTab(key)}
                className={cn(
                  "whitespace-nowrap rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors",
                  active
                    ? "bg-panel text-foreground shadow-sm"
                    : "text-muted hover:text-foreground",
                )}
              >
                {t(TAB_KEYS[key])}
              </button>
            );
          })}
        </div>
      </div>

      <section
        id={`cockpit-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`cockpit-tab-${tab}`}
        className="mt-3 min-w-0"
      >
        {tab === "review" ? (
          <ReviewPanel />
        ) : tab === "streak" ? (
          boards.isPending ? (
            <CockpitTableSkeleton />
          ) : snapshot ? (
            <StreakLadder snapshot={snapshot} />
          ) : (
            <CockpitUnavailable onRetry={() => void boards.refetch()} />
          )
        ) : poolRows ? (
          <PoolTable tab={poolTab ?? "limit_up"} rows={poolRows} source="biying" />
        ) : activeDate === null || (pools.isPending && !poolBlock) ? (
          // Still reading the pool: show the frame, never a premature fallback.
          <CockpitTableSkeleton />
        ) : derivedRows ? (
          <div className="space-y-3">
            <PoolSourceNote source="derived" />
            <BoardTable rows={derivedRows} onOpen={openSymbol} />
          </div>
        ) : tab === "strong" ? (
          <CockpitUnavailable
            onRetry={reload}
            title={t("cockpit.pool.strongTitle")}
            message={t("cockpit.pool.strongFallback")}
            note={poolNote}
          />
        ) : (
          <CockpitUnavailable onRetry={reload} note={poolNote} />
        )}
      </section>

      <footer className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/60 pt-2 text-[10px] text-faint">
        {snapshot ? (
          <span className="num">{t("cockpit.universe", { count: snapshot.universe })}</span>
        ) : null}
        <span className="min-w-0 truncate">{t("cockpit.disclaimer")}</span>
      </footer>
    </div>
  );
}
