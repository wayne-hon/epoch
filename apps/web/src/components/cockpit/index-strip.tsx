"use client";

import { formatPercent, formatPrice } from "@epoch/core";
import { cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo } from "react";
import {
  formatQuoteClock,
  freshestQuoteTime,
  INDEX_SYMBOLS,
  indexBadgeState,
  indexStripBadge,
  mergeIndexQuotes,
  parseOverviewLive,
} from "@/components/overview/live-indices";
import { QuoteStatusBadge } from "@/components/overview/quote-status-badge";
import { useIndexQuoteFeed } from "@/components/overview/use-index-quote-feed";
import { useI18n } from "@/lib/i18n";
import { useLivePolling } from "@/lib/live";
import { overviewQuery } from "@/lib/queries";
import { changeToneClass } from "@/lib/workbench";
import { boardDirection } from "./helpers";

/**
 * Top index snapshot: 上证指数 / 深证成指 / 创业板指.
 *
 * Refreshed by the realtime index feed (`GET /api/v1/index/quotes`, one request,
 * 2 s inside a live session). The overview query is still read once as the
 * fallback — undeployed route, partial batch, upstream down — and only keeps its
 * 5 s cadence while the feed is degraded. A closed market polls nothing and the
 * strip shows 「已收盘」 with the last close clock.
 *
 * Every card carries the vendor's print clock and a freshness badge: 「缓存」
 * whenever its numbers came from the overview fallback or the row has no print
 * time, so a cached index can never masquerade as realtime.
 */
export function IndexStrip() {
  const { t, formatDate } = useI18n();
  const indexFeed = useIndexQuoteFeed("cn");
  const polling = useLivePolling("index", "cn");
  const overview = useQuery(
    overviewQuery("cn", {
      enabled: polling.visible,
      refetchInterval: polling.polling && indexFeed.fallback ? polling.refetchInterval : false,
    }),
  );

  const overviewLive = useMemo(() => parseOverviewLive(overview.data), [overview.data]);
  const rows = useMemo(
    () =>
      mergeIndexQuotes(
        orderIndices(overview.data?.indices ?? []),
        indexFeed.quotes?.status === "ok" ? indexFeed.quotes.data.quotes : [],
        overviewLive,
      ),
    [overview.data, indexFeed.quotes, overviewLive],
  );
  const stripBadge = indexStripBadge(rows, { session: indexFeed.session });
  const stripTime = freshestQuoteTime(rows) ?? overview.data?.asOf ?? null;
  const unavailable = overview.isError || (!overview.isPending && rows.length === 0);

  const reload = () => {
    void overview.refetch();
    indexFeed.refetch();
  };

  return (
    <section aria-label={t("cockpit.index.label")} className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="eyebrow">{t("cockpit.index.label")}</span>
        {stripBadge ? <QuoteStatusBadge badge={stripBadge} time={stripTime} /> : null}
      </div>

      <div className="mt-2 -mx-1 flex snap-x gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {overview.isPending
          ? INDEX_SYMBOLS.map((symbol) => (
              <Skeleton
                key={symbol}
                className="h-[5.5rem] w-[9.5rem] shrink-0 rounded-lg sm:w-auto sm:max-w-[18rem] sm:flex-1"
              />
            ))
          : rows.map((row) => {
              const instrument = row.instrument;
              const direction = boardDirection(instrument.quote.changePercent);
              const badge = indexBadgeState({
                session: indexFeed.session,
                source: row.source,
                time: row.time,
              });
              const clock =
                formatQuoteClock(row.time) ??
                (row.time
                  ? formatDate(row.time, { dateStyle: undefined, timeStyle: "medium" })
                  : null);
              return (
                <Link
                  key={instrument.symbol}
                  href={`/symbols/${encodeURIComponent(instrument.symbol)}`}
                  className="w-[9.5rem] shrink-0 snap-start rounded-lg border border-border/70 bg-surface/50 px-3 py-2 transition-colors hover:border-border-strong sm:w-auto sm:max-w-[18rem] sm:flex-1"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate text-[11px] font-medium text-muted">
                      {instrument.name || instrument.symbol}
                    </span>
                    <span className="num shrink-0 text-[9px] text-faint">
                      {instrument.symbol.split(".")[0]}
                    </span>
                  </div>
                  <div className="num mt-1 text-base font-medium text-foreground">
                    {formatPrice(instrument.quote.price, instrument.currency)}
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-1">
                    <span className={cn("num text-[11px]", changeToneClass(direction))}>
                      {formatPercent(instrument.quote.changePercent)}
                    </span>
                    {clock ? (
                      <span className="num shrink-0 text-[9px] text-faint">{clock}</span>
                    ) : null}
                  </div>
                  <QuoteStatusBadge badge={badge} showTime={false} className="mt-1 text-[9px]" />
                </Link>
              );
            })}

        {unavailable ? (
          <button
            type="button"
            onClick={reload}
            className="w-[9.5rem] shrink-0 rounded-lg border border-dashed border-border/80 px-3 py-2 text-left text-[11px] text-faint transition-colors hover:text-muted sm:w-auto sm:max-w-[18rem] sm:flex-1"
          >
            {t("cockpit.index.unavailable")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Puts the registry indices first and keeps any extra overview index after
 * them, so a data source that renames a row never blanks the whole strip.
 */
function orderIndices<T extends { symbol: string }>(indices: readonly T[]): T[] {
  const bySymbol = new Map(indices.map((instrument) => [instrument.symbol, instrument]));
  const ordered = INDEX_SYMBOLS.flatMap((symbol) => {
    const instrument = bySymbol.get(symbol);
    return instrument ? [instrument] : [];
  });
  const known = new Set<string>(INDEX_SYMBOLS);
  return [...ordered, ...indices.filter((instrument) => !known.has(instrument.symbol))].slice(0, 3);
}
