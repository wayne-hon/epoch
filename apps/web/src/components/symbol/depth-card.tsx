"use client";

import { formatPrice } from "@epoch/core";
import { cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { LiveBadge } from "@/components/ui/live-badge";
import { useI18n } from "@/lib/i18n";
import { useLivePolling } from "@/lib/live";
import { depthQuery } from "@/lib/queries";
import {
  buildDepthBook,
  DEPTH_LEVELS,
  type DepthRow,
  depthDisplayRows,
  depthSizeMax,
  depthTone,
  formatUpdateClock,
} from "./depth-model";

const TONE_CLASS: Record<"up" | "down" | "flat", string> = {
  up: "text-down",
  down: "text-up",
  flat: "text-muted",
};

/**
 * Five-level order book (五档盘口) for the symbol page.
 *
 * Rendered next to the intraday chart on wide screens and collapsed under it on
 * phones. The book follows the A-share convention — 卖5 at the top down to 卖1,
 * then 买1 down to 买5 — with prices coloured against yesterday's close (red up,
 * green down) and sizes converted from 股 to 手.
 *
 * The refresh is session-aware: `useLivePolling` reads the same market calendar
 * as the API, so the 2 s poll only runs inside 09:30–11:30 / 13:00–15:00 on
 * trading days (plus the 09:15 call auction), pauses while the tab is hidden and
 * stops at the close.
 */
export function DepthCard({
  symbol,
  currency,
  prevClose,
  className,
}: {
  symbol: string;
  currency: string;
  /** Yesterday's close; only used for the red/green price colour. */
  prevClose?: number;
  className?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    if (window.innerWidth < 1024) setExpanded(false);
  }, []);

  /**
   * The book refreshes every 2 s inside continuous trading only; the shared
   * session clock (30 s) notices lunch and the close, and `useLivePolling`
   * pauses the poll while the tab is hidden.
   */
  const livePolling = useLivePolling("depth");
  const query = useQuery(
    depthQuery(symbol, {
      enabled: livePolling.visible,
      refetchInterval: livePolling.refetchInterval,
    }),
  );

  const response = query.data;
  const snapshot = response?.status === "ok" ? response.data : undefined;
  const book = useMemo(() => (snapshot ? buildDepthBook(snapshot) : null), [snapshot]);
  const rows = useMemo(() => (book ? depthDisplayRows(book) : []), [book]);
  const sizeMax = useMemo(() => (book ? depthSizeMax(book) : 0), [book]);
  const hasLevels = rows.some((row) => row.level !== null);

  const updatedAt =
    formatUpdateClock(snapshot?.time) ??
    (query.dataUpdatedAt > 0 ? formatUpdateClock(query.dataUpdatedAt) : null);

  const header = (
    <div className="flex items-center justify-between gap-2 px-2.5 py-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[11px] font-medium text-foreground">
          {t("symbol.depth.title")}
        </span>
        <LiveBadge asOf={query.dataUpdatedAt > 0 ? query.dataUpdatedAt : null} showTime={false} />
      </div>
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? t("symbol.depth.collapse") : t("symbol.depth.expand")}
        onClick={() => setExpanded((current) => !current)}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-faint transition-colors hover:text-foreground lg:hidden"
      >
        <ChevronDown className={cn("size-3.5 transition-transform", expanded && "rotate-180")} />
      </button>
    </div>
  );

  return (
    <section
      className={cn(
        "w-full min-w-0 rounded-lg border border-border/60 bg-background/20",
        className,
      )}
      aria-label={t("symbol.depth.title")}
    >
      {header}

      <div className={cn(expanded ? "block" : "hidden", "lg:block")}>
        <div className="flex items-center justify-between gap-1 border-y border-border/60 bg-panel/30 px-2.5 py-1 text-[9px] text-faint">
          <span className="w-7 shrink-0">{t("symbol.depth.side")}</span>
          <span className="flex-1 text-right">{t("symbol.depth.price")}</span>
          <span className="flex-1 text-right">{t("symbol.depth.volume")}</span>
        </div>

        {query.isPending ? (
          <DepthSkeleton />
        ) : !snapshot ? (
          <DepthUnavailable
            notDeployed={
              query.data?.status === "unavailable" ? query.data.notDeployed === true : false
            }
            note={query.data?.status === "unavailable" ? query.data.note : undefined}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <>
            <div className="py-0.5">
              {rows.map((row, index) => (
                <Fragment key={`${row.side}-${index}`}>
                  <DepthLine
                    side={row.side}
                    rank={row.side === "ask" ? DEPTH_LEVELS - index : index - DEPTH_LEVELS + 1}
                    level={row.level}
                    currency={currency}
                    prevClose={prevClose}
                    sizeMax={sizeMax}
                  />
                  {index === DEPTH_LEVELS - 1 ? (
                    <div className="mx-2 my-0.5 h-px bg-border/60" aria-hidden />
                  ) : null}
                </Fragment>
              ))}
            </div>
            {hasLevels ? null : (
              <p className="px-2.5 pb-1.5 text-center text-[9px] text-faint">
                {t("symbol.depth.empty")}
              </p>
            )}
          </>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-border/60 px-2.5 py-1 text-[9px] text-faint">
          <span>{t("symbol.depth.unit")}</span>
          {updatedAt ? (
            <span className="num">{t("symbol.depth.updated", { time: updatedAt })}</span>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function DepthLine({
  side,
  rank,
  level,
  currency,
  prevClose,
  sizeMax,
}: {
  side: "ask" | "bid";
  rank: number;
  level: DepthRow | null;
  currency: string;
  prevClose?: number;
  sizeMax: number;
}) {
  const { t } = useI18n();
  const tone = level ? depthTone(level.price, prevClose) : "flat";
  const width = level && sizeMax > 0 ? Math.min(100, (level.volume / sizeMax) * 100) : 0;
  const label =
    side === "ask" ? t("symbol.depth.askLevel", { rank }) : t("symbol.depth.bidLevel", { rank });

  return (
    <div className="relative flex items-center justify-between gap-1 px-2.5 py-[2px]">
      {level ? (
        <span
          aria-hidden
          className="absolute inset-y-[1px] right-1 rounded-sm bg-muted/15"
          style={{ width: `${width}%` }}
        />
      ) : null}
      <span className="relative z-10 w-7 shrink-0 text-[9px] text-faint">{label}</span>
      <span className={cn("num relative z-10 flex-1 text-right text-[10px]", TONE_CLASS[tone])}>
        {level ? formatPrice(level.price, currency) : "—"}
      </span>
      <span className="num relative z-10 flex-1 text-right text-[10px] text-muted">
        {level ? level.lots.toLocaleString("en-US") : "—"}
      </span>
    </div>
  );
}

function DepthSkeleton() {
  return (
    <div className="space-y-1 px-2.5 py-1.5">
      {Array.from({ length: DEPTH_LEVELS * 2 }).map((_, index) => (
        <Skeleton key={index} className="h-3 w-full" />
      ))}
    </div>
  );
}

function DepthUnavailable({
  notDeployed,
  note,
  onRetry,
}: {
  notDeployed: boolean;
  note?: string;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="px-2.5 py-3 text-center" role="status">
      <p className="text-[10px] text-muted">{t("symbol.depth.unavailable")}</p>
      <p className="mt-1 break-words text-[9px] leading-relaxed text-faint">
        {notDeployed || !note ? t("symbol.depth.unavailableNote") : note}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-1.5 rounded border border-border/80 px-2 py-0.5 text-[10px] text-muted transition-colors hover:text-foreground"
      >
        {t("common.retry")}
      </button>
    </div>
  );
}
