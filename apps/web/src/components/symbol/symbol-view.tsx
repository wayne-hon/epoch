"use client";

import { buttonVariants, Card, cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { apiErrorStatus } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import {
  isBatchComplete,
  LIVE_INTERVALS,
  quoteChange,
  quotesAsOf,
  quotesBySymbol,
  useLivePolling,
} from "@/lib/live";
import {
  candlesQuery,
  instrumentProfileQuery,
  instrumentQuery,
  marketMapQuery,
  quotesQuery,
} from "@/lib/queries";
import { AnnouncementList } from "./announcement-list";
import { CapitalPanel } from "./capital-panel";
import { CompanyProfile } from "./company-profile";
import { DepthCard } from "./depth-card";
import { KeyMetrics } from "./key-metrics";
import { buildSymbolMetrics, inferShares, type QuoteInput } from "./metrics-model";
import { findIndustryPosition } from "./peer-model";
import { PeerPanel } from "./peer-panel";
import { PricePanel } from "./price-panel";
import { ResearchEntrances } from "./research-entrances";
import { type HeaderQuote, SymbolHeader } from "./symbol-header";
import { SymbolPanel } from "./symbol-panel";
import { TickPanel } from "./tick-panel";

/**
 * 同花顺式个股详情页（满幅三栏）。
 *
 * Layout: a full-bleed grid instead of the old 86rem column —
 *
 * - **left** (240–300px): dense key indicators, industry position, company
 *   profile;
 * - **centre** (fills the rest): the price-action card (分时/5日/日K/对比 with
 *   drawing tools) and the estimated chip distribution;
 * - **right** (220–280px): the five-level order book, capital block, tick-trade
 *   placeholder and the latest disclosures. The order book used to hide inside
 *   the intraday tab; it is now always visible.
 *
 * Data is a federation of independent queries, so one failing vendor block only
 * degrades its own panel: `instrumentQuery` is the existence check (404), while
 * `instrumentProfileQuery` carries quote/history/stats/announcements blocks.
 */
export function SymbolView({ symbol }: { symbol: string }) {
  const { t, formatDate } = useI18n();
  const detailQuery = useQuery(instrumentQuery(symbol));

  /**
   * Live header quote. The batch endpoint is one request for the whole screen
   * and is preferred; while it is not deployed yet (404) the profile quote is
   * polled at the same 2 s cadence for this single symbol. Both paths stop
   * polling outside the session or while the tab is hidden (`useLivePolling`).
   */
  const quotePolling = useLivePolling("quote");
  const [batchFallback, setBatchFallback] = useState(false);
  const batchQuery = useQuery(
    quotesQuery([symbol], {
      enabled: quotePolling.polling && !batchFallback,
      refetchInterval: quotePolling.refetchInterval,
    }),
  );
  const batchResponse = batchQuery.data;
  const batchQuote =
    batchResponse?.status === "ok"
      ? quotesBySymbol(batchResponse.data.quotes).get(symbol)
      : undefined;
  // A 404 means the route is not deployed yet; an `ok` answer without this
  // symbol means the feed does not cover it (e.g. an index). Both fall back to
  // the profile quote for this one instrument.
  const batchUnavailable = batchResponse !== undefined && !isBatchComplete(batchResponse, [symbol]);

  useEffect(() => {
    if (batchUnavailable) setBatchFallback(true);
  }, [batchUnavailable]);

  const profileQuery = useQuery({
    ...instrumentProfileQuery(symbol),
    refetchInterval:
      quotePolling.polling && batchFallback ? LIVE_INTERVALS.quote : (false as const),
  });

  // Daily bars serve two derived blocks: the volume ratio (metrics) and the chip
  // estimate. The candlestick chart asks for the same key, so this is one fetch.
  const candlesQueryResult = useQuery(candlesQuery(symbol, "1d", 500));

  // Industry position from the whole-market map (top 300 by market cap).
  const mapQuery = useQuery(marketMapQuery("cn", { weight: "marketCap", limit: 300 }));

  /**
   * `now` starts at the epoch so the server and the first client render agree;
   * after hydration it becomes the real clock, which only the intraday volume
   * ratio depends on. No hydration mismatch, and the correction is invisible.
   */
  const [now, setNow] = useState<Date>(() => new Date(0));
  useEffect(() => {
    setNow(new Date());
  }, []);

  // 全市场覆盖：detail 失败（不在标的池）但档案接口给出了临时档案时，页面继续渲染。
  const adhoc = profileQuery.data?.tracked === false;
  if (detailQuery.isError && !adhoc) {
    if (profileQuery.isPending) {
      return (
        <div className="w-full px-1.5 py-1.5">
          <div className="h-[64px] animate-pulse rounded-lg bg-panel/30" />
          <div className="mt-1.5 h-[420px] animate-pulse rounded-lg bg-panel/30" />
        </div>
      );
    }
    const notFound = apiErrorStatus(detailQuery.error) === 404;
    return (
      <div className="mx-auto w-full max-w-xl px-4 py-16">
        <ErrorState
          title={notFound ? t("symbol.notFound") : t("symbol.noData", { symbol })}
          message={notFound ? t("symbol.notFoundBody", { symbol }) : undefined}
          error={notFound ? undefined : detailQuery.error}
          onRetry={notFound ? undefined : () => void detailQuery.refetch()}
        />
        <div className="mt-6 text-center">
          <Link
            href="/markets"
            className="inline-flex items-center gap-1.5 text-xs text-muted transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" /> {t("symbol.back")}
          </Link>
        </div>
      </div>
    );
  }

  const detail = detailQuery.data;
  const profile = profileQuery.data;
  const quoteBlock = profile?.quote;
  const profileQuote = quoteBlock?.status === "ok" ? quoteBlock.data : undefined;
  const historyBlock = profile?.history;
  const history = historyBlock?.status === "ok" ? historyBlock.data : undefined;
  const statsBlock = profile?.stats;
  const profileStats = statsBlock?.status === "ok" ? statsBlock.data : undefined;
  const announcementBlock = profile?.announcements;
  const announcements = announcementBlock?.status === "ok" ? (announcementBlock.data ?? []) : [];

  const currency = detail?.currency ?? "CNY";
  const announcementState = profileQuery.isPending
    ? "loading"
    : announcementBlock?.status === "ok"
      ? "ok"
      : "unavailable";

  /**
   * Header quote priority: the 2 s batch quote, then the profile quote (which
   * is what polls when the batch route is absent), then the static detail quote
   * so a page whose live feeds are all down still shows the last close.
   */
  const headerQuote: HeaderQuote | undefined = batchQuote
    ? {
        price: batchQuote.price,
        ...quoteChange(batchQuote),
        updatedAt:
          quotesAsOf(batchResponse, profileQuote?.timestamp) ??
          detail?.quote.updatedAt ??
          Date.now(),
        live: true,
      }
    : profileQuote
      ? {
          price: profileQuote.price,
          change: profileQuote.price - profileQuote.prevClose,
          changePercent:
            profileQuote.prevClose === 0
              ? 0
              : (profileQuote.price - profileQuote.prevClose) / profileQuote.prevClose,
          updatedAt: profileQuote.timestamp,
          live: true,
        }
      : detail
        ? {
            price: detail.quote.price,
            change: detail.quote.change,
            changePercent: detail.quote.changePercent,
            updatedAt: detail.quote.updatedAt,
            live: false,
          }
        : undefined;

  const quoteInput: QuoteInput | null = profileQuote
    ? {
        price: profileQuote.price,
        prevClose: profileQuote.prevClose,
        open: profileQuote.open,
        high: profileQuote.high,
        low: profileQuote.low,
        volume: profileQuote.volume,
        amount: profileQuote.amount,
        timestamp: profileQuote.timestamp,
      }
    : batchQuote
      ? {
          price: batchQuote.price,
          prevClose: batchQuote.prevClose,
          volume: batchQuote.volume,
          amount: batchQuote.amount,
          timestamp: batchQuote.time,
        }
      : null;

  const candles = candlesQueryResult.data?.candles ?? [];

  const metrics = buildSymbolMetrics({
    quote: quoteInput,
    stats: profileStats
      ? {
          marketCap: profileStats.marketCap,
          floatMarketCap: profileStats.floatMarketCap,
          pe: profileStats.pe,
          pb: profileStats.pb,
          turnoverRate: profileStats.turnoverRate,
          amplitude: profileStats.amplitude,
          marketCapSource: profileStats.marketCapSource,
        }
      : null,
    history: history
      ? {
          lastClose: history.lastClose,
          high52w: history.high52w,
          low52w: history.low52w,
          changeYtd: history.changeYtd,
        }
      : null,
    detail: detail
      ? {
          sharesOutstanding: detail.sharesOutstanding,
          stats: {
            open: detail.stats.open,
            high: detail.stats.high,
            low: detail.stats.low,
            previousClose: detail.stats.previousClose,
            marketCap: detail.stats.marketCap,
            fiftyTwoWeekHigh: detail.stats.fiftyTwoWeekHigh,
            fiftyTwoWeekLow: detail.stats.fiftyTwoWeekLow,
            volatility30d: detail.stats.volatility30d,
            changeYtd: detail.stats.changeYtd,
          },
        }
      : null,
    candles,
    now,
  });

  const metricsState: "loading" | "ok" | "unavailable" =
    profileQuery.isPending && !batchQuote
      ? "loading"
      : quoteBlock?.status === "ok"
        ? "ok"
        : "unavailable";

  // The chip estimate needs the daily bars and a free-float share count; both
  // are real inputs, but the distribution itself is an estimate and is labelled
  // as such by the panel.
  const floatShares = inferShares(profileStats?.floatMarketCap, headerQuote?.price);

  const mapResponse = mapQuery.data;
  const position =
    mapResponse?.status === "ok" ? findIndustryPosition(mapResponse.data, symbol) : null;
  const peerState: "loading" | "ok" | "unavailable" = mapQuery.isPending
    ? "loading"
    : mapResponse?.status === "ok"
      ? "ok"
      : "unavailable";

  const asOfClock =
    headerQuote?.updatedAt === undefined
      ? null
      : formatDate(headerQuote.updatedAt, { dateStyle: undefined, timeStyle: "short" });

  return (
    <div className="w-full px-1.5 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <Link
          href="/markets"
          className="inline-flex items-center gap-1.5 text-[11px] text-muted transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" /> {t("symbol.back")}
        </Link>
        <span className="text-[9px] text-faint">{t("sym.source.footer")}</span>
      </div>

      <SymbolHeader
        symbol={symbol}
        detail={detail}
        quote={headerQuote}
        {...(adhoc && profileQuery.data
          ? {
              identity: {
                name: profileQuery.data.instrument.name,
                exchange: profileQuery.data.instrument.exchange,
              },
            }
          : {})}
      />

      {adhoc ? (
        <p className="mt-1 rounded-sm border border-warning/40 bg-warning/10 px-2 py-1 text-[10px] leading-relaxed text-warning">
          {t("sym.adhoc.banner")}
        </p>
      ) : null}

      <div
        data-symbol-grid
        className="mt-1.5 grid grid-cols-1 gap-1.5 lg:grid-cols-[240px_minmax(0,1fr)_220px] xl:grid-cols-[300px_minmax(0,1fr)_280px]"
      >
        {/* Left: indicators, industry position, archive. */}
        <div className="order-2 flex min-w-0 flex-col gap-1.5 lg:order-1">
          <KeyMetrics rows={metrics} currency={currency} state={metricsState} />
          <PeerPanel state={peerState} position={position} />
          {detail ? (
            <CompanyProfile detail={detail} />
          ) : adhoc ? (
            <SymbolPanel title={t("symbol.company.title")}>
              <p className="px-1 py-2 text-[10px] leading-relaxed text-faint">
                {t("sym.adhoc.archive")}
              </p>
            </SymbolPanel>
          ) : (
            <CompanyProfileSkeleton />
          )}
        </div>

        {/* Centre: the chart is the page. */}
        <div className="order-1 flex min-w-0 flex-col gap-1.5 lg:order-2">
          <PricePanel
            symbol={symbol}
            currency={currency}
            fallbackPrevClose={profileQuote?.prevClose ?? detail?.stats.previousClose}
            floatShares={floatShares}
          />
          <ResearchEntrances symbol={symbol} />
        </div>

        {/* Right: book, capital, ticks, disclosures. */}
        <div className="order-3 flex min-w-0 flex-col gap-1.5">
          <DepthCard
            symbol={symbol}
            currency={currency}
            prevClose={profileQuote?.prevClose ?? detail?.stats.previousClose}
          />
          <CapitalPanel rows={metrics} currency={currency} asOf={asOfClock} />
          <TickPanel />
          <AnnouncementList state={announcementState} items={announcements} />
        </div>
      </div>

      <FooterCard symbol={symbol} />
    </div>
  );
}

/**
 * Bottom strip: 52-week range plus one explicit "use this symbol" CTA.
 *
 * Kept out of the three columns because it is context, not a trading panel; the
 * range slider is the only place the page still needs generous whitespace.
 */
function FooterCard({ symbol }: { symbol: string }) {
  const { t } = useI18n();
  const encoded = encodeURIComponent(symbol);
  return (
    <Card className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-[10px] text-muted">{t("symbol.cta.title")}</span>
        <span className="min-w-0 truncate text-[10px] text-faint">
          {t("symbol.cta.body", { symbol })}
        </span>
      </div>
      <Link
        href={`/research?symbol=${encoded}`}
        className={cn(buttonVariants({ variant: "accent", size: "sm" }), "h-6 px-2 text-[10px]")}
      >
        {t("symbol.cta.button")} <ChevronRight className="size-3" />
      </Link>
    </Card>
  );
}

function CompanyProfileSkeleton() {
  return (
    <Card className="p-2">
      <Skeleton className="h-3 w-20" />
      <div className="mt-2 grid grid-cols-2 gap-1">
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="h-3 w-full" />
        ))}
      </div>
    </Card>
  );
}
