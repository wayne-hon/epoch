"use client";

import { cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  formatQuoteClock,
  freshestQuoteTime,
  INDEX_QUOTE_INTERVAL_MS,
  INDEX_SYMBOLS,
  indexBadgeState,
  indexStripBadge,
  mergeIndexQuotes,
  parseOverviewLive,
} from "@/components/overview/live-indices";
import { QuoteStatusBadge } from "@/components/overview/quote-status-badge";
import { ErrorState } from "@/components/ui/error-state";
import { useI18n } from "@/lib/i18n";
import { isBatchComplete, useLivePolling } from "@/lib/live";
import {
  indexQuotesQuery,
  MARKET_MAP_DEFAULT_LIMIT,
  marketBoardsQuery,
  marketMapQuery,
  marketPoolsQuery,
  marketSparklineQuery,
  marketTreemapQuery,
  overviewQuery,
} from "@/lib/queries";
import { usePageHeight } from "../layout/use-page-height";
import { DESK_MIN_WIDTH } from "./desk-layout";
import {
  type DeskSource,
  type DeskTreemap,
  isCachedSource,
  resolveBreadth,
  resolveTreemap,
} from "./desk-model";
import { activeDeskQueries, marketData } from "./desk-queries";
import { type DeskControls, DeskToolbar, type DeskView } from "./desk-toolbar";
import { SourceBadge } from "./freshness";
import { IndexPanel, type IndexTile, type PulseRow } from "./index-panel";
import { IndustryRankPanel } from "./industry-rank";
import { MapToolbar } from "./map-toolbar";
import {
  breadthRowsFromDeskBreadth,
  industryRowsFromGroups,
  industryRowsFromMap,
  type MapUniverse,
  mapBreadthIsWholeMarket,
  mapBreadthRows,
  mapBreadthTotals,
  mapTreemapModel,
} from "./market-map-model";
import { DeskPanel } from "./panel";
import { latestTradingDay } from "./pool-model";
import { PoolPanel, type PoolSource, type PoolStats } from "./pool-panel";
import { Treemap } from "./treemap";

/** Registry indices plus the CSI 300, which the index-quote route can serve. */
const CSI300_SYMBOL = "000300.SH";
const DESK_INDEX_SYMBOLS = [...INDEX_SYMBOLS, CSI300_SYMBOL] as const;

/** Cadence of the whole-market map while the A-share session is live (5 s). */
const MAP_INTERVAL_MS = 5_000;
const SPARKLINE_POINTS = 40;

/**
 * Market desk: a one-screen, full-bleed cockpit.
 *
 * The page is not a document — it is a terminal screen. Its root is exactly
 * `100dvh − header`, all four gutters are 6 px, and the three columns share what
 * is left: 300px of indices/trend/breadth/turnover, a full-height whole-market
 * Shenwan treemap, and 380px of limit-up pool + industry ranking. Nothing in a
 * column scrolls; the panel rows that do not fit are dropped dynamically, and
 * the residual space is filled by the sparklines, the breadth bars, the board
 * ladder and the industry distribution strip.
 *
 * Data degrades explicitly. The whole-market map (`/market/map`) needs a full
 * industry sync and may 404 while it lands: the desk then keeps the older
 * pools/boards/movers heatmap, derives the industry ranking from those groups
 * and says so with a cached-date badge. Live polling only runs inside an A-share
 * session (`useLivePolling`), and every block labels its own `asOf`/trading date
 * instead of borrowing the clock.
 */
export function DashboardView() {
  const [market, setMarket] = useState("cn");
  const [view, setView] = useState<DeskView>("marketCap");
  const frame = usePageHeight(DESK_MIN_WIDTH);
  const controls: DeskControls = {
    market,
    view,
    onViewChange: setView,
    onMarketChange(next) {
      setMarket(next);
      if (next !== "cn" && view === "amount") setView("marketCap");
    },
  };
  return (
    <div
      className="motion-enter flex w-full min-w-0 flex-col gap-1.5 p-1.5"
      style={frame === null ? undefined : { height: frame }}
      data-desk-frame={frame ?? undefined}
      data-desk-ready="true"
    >
      <MarketBoard controls={controls} frame={frame} />
    </div>
  );
}

function MarketBoard({ controls, frame }: { controls: DeskControls; frame: number | null }) {
  const { market, view: weight } = controls;
  const { t, formatDate } = useI18n();
  /* Universe of the heatmap: the whole market (market-cap top N) or the CSI 300
     approximation. Both come from the same `/market/map` route, so the toggle is
     a query parameter, not a second data path. */
  const [mapUniverse, setMapUniverse] = useState<MapUniverse>("cn");
  const livePolling = useLivePolling("overview", market);
  const indexPolling = useLivePolling("index", market);
  const poolPolling = useLivePolling("pools", market);
  const boardPolling = useLivePolling("boards", market);
  const sparklinePolling = useLivePolling("intraday", market);
  /** Realtime feeds are A-share capabilities; other markets stay on overview. */
  const realtimeSupported = market === "cn";

  /* Trading date is read after mount: a weekend card should show Friday's pools,
     and the server render must stay deterministic. */
  const [poolDate, setPoolDate] = useState<string | null>(null);
  useEffect(() => {
    const update = () => setPoolDate(latestTradingDay());
    update();
    const timer = window.setInterval(update, 60000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  /* ---------------------------------------------------------------------- */
  /* The one-screen frame: viewport − measured header                        */
  /* ---------------------------------------------------------------------- */

  /* ---------------------------------------------------------------------- */
  /* Realtime index feed: four indices, overview rows as labelled fallback   */
  /* ---------------------------------------------------------------------- */

  const indexQuotes = useQuery(
    indexQuotesQuery([...DESK_INDEX_SYMBOLS], {
      enabled: realtimeSupported && indexPolling.visible,
      refetchInterval: realtimeSupported && indexPolling.polling ? INDEX_QUOTE_INTERVAL_MS : false,
    }),
  );
  const indexQuotesData = marketData(realtimeSupported, indexQuotes.data);
  const indexComplete =
    indexQuotesData?.status === "ok" && isBatchComplete(indexQuotesData, DESK_INDEX_SYMBOLS);
  const indexFallback =
    !realtimeSupported || indexQuotes.isError || (indexQuotesData !== undefined && !indexComplete);

  const overview = useQuery(
    overviewQuery(market, {
      enabled: livePolling.visible,
      refetchInterval: livePolling.polling && indexFallback ? livePolling.refetchInterval : false,
    }),
  );
  const { data, isPending, isError, error, refetch } = overview;

  /* ---------------------------------------------------------------------- */
  /* Sentiment pools + derived board snapshot (A-share only)                 */
  /* ---------------------------------------------------------------------- */

  const poolOptions = {
    enabled: realtimeSupported && poolPolling.visible && poolDate !== null,
    refetchInterval: poolPolling.refetchInterval,
  };
  const limitUpQuery = useQuery(marketPoolsQuery("limit_up", poolDate, poolOptions));
  const limitUpQueryData = marketData(realtimeSupported, limitUpQuery.data);
  const strongQuery = useQuery(marketPoolsQuery("strong", poolDate, poolOptions));
  const strongQueryData = marketData(realtimeSupported, strongQuery.data);
  const brokenQuery = useQuery(marketPoolsQuery("broken", poolDate, poolOptions));
  const brokenQueryData = marketData(realtimeSupported, brokenQuery.data);
  const limitDownQuery = useQuery(marketPoolsQuery("limit_down", poolDate, poolOptions));
  const limitDownQueryData = marketData(realtimeSupported, limitDownQuery.data);

  const pools = useMemo(
    () => ({
      limit_up: limitUpQueryData,
      strong: strongQueryData,
      broken: brokenQueryData,
      limit_down: limitDownQueryData,
    }),
    [limitUpQueryData, strongQueryData, brokenQueryData, limitDownQueryData],
  );

  const boardsQuery = useQuery(
    marketBoardsQuery(market, {
      enabled: realtimeSupported && boardPolling.visible,
      refetchInterval: boardPolling.refetchInterval,
    }),
  );
  const boardsQueryData = marketData(realtimeSupported, boardsQuery.data);

  /* ---------------------------------------------------------------------- */
  /* Desk routes: whole-market map (5 s live), treemap/sparkline fallbacks   */
  /* ---------------------------------------------------------------------- */

  const mapQuery = useQuery(
    marketMapQuery(mapUniverse, {
      // The whole-market map route ships with the API, so it is requested
      // unconditionally. A server-side probe used to gate this, and one slow cold
      // probe silently dropped the desk onto the treemap for 30s (the e2e suite
      // caught it); if the route ever fails the pools/boards fallback still runs.
      enabled: realtimeSupported && livePolling.visible,
      refetchInterval: livePolling.polling ? MAP_INTERVAL_MS : false,
      staleTime: MAP_INTERVAL_MS,
      weight,
    }),
  );
  const map = realtimeSupported && mapQuery.data?.status === "ok" ? mapQuery.data.data : null;

  const treemapQuery = useQuery(
    marketTreemapQuery("pools", 60, {
      enabled: realtimeSupported && livePolling.visible && map === null,
      refetchInterval: livePolling.polling ? livePolling.refetchInterval : false,
      staleTime: 15_000,
    }),
  );
  const treemapQueryData = marketData(realtimeSupported, treemapQuery.data);

  /* The pools universe answers `unavailable` while the vendor pool is blocked,
     even though the route itself is healthy. The watchlist universe is the next
     best named-sector payload, so it is fetched only after that answer. */
  const watchlistTreemapQuery = useQuery(
    marketTreemapQuery("watchlist", 60, {
      enabled:
        map === null &&
        realtimeSupported &&
        livePolling.visible &&
        treemapQueryData?.status === "unavailable",
      refetchInterval: livePolling.polling ? livePolling.refetchInterval : false,
      staleTime: 15_000,
    }),
  );
  const watchlistTreemapQueryData = marketData(realtimeSupported, watchlistTreemapQuery.data);

  const sparklineQuery = useQuery(
    marketSparklineQuery(DESK_INDEX_SYMBOLS, SPARKLINE_POINTS, {
      enabled: realtimeSupported && sparklinePolling.visible,
      refetchInterval: sparklinePolling.refetchInterval,
      staleTime: 15_000,
    }),
  );
  const sparklineQueryData = marketData(realtimeSupported, sparklineQuery.data);

  /* ---------------------------------------------------------------------- */
  /* Derived view models                                                    */
  /* ---------------------------------------------------------------------- */

  const overviewLive = useMemo(() => parseOverviewLive(data), [data]);
  const indexRows = useMemo(
    () =>
      mergeIndexQuotes(
        data?.indices ?? [],
        indexQuotesData?.status === "ok" ? indexQuotesData.data.quotes : [],
        overviewLive,
      ),
    [data, indexQuotesData, overviewLive],
  );
  const stripBadge = indexStripBadge(indexRows, { session: indexPolling.session });
  const stripTime = freshestQuoteTime(indexRows) ?? data?.asOf ?? null;
  const stripClock =
    formatQuoteClock(stripTime) ??
    (stripTime ? formatDate(stripTime, { dateStyle: undefined, timeStyle: "medium" }) : null);

  const indexTiles = useMemo<IndexTile[]>(() => {
    const tiles: IndexTile[] = indexRows.map((row) => ({
      symbol: row.instrument.symbol,
      name: row.instrument.name,
      price: row.instrument.quote.price,
      changePercent: row.instrument.quote.changePercent,
      currency: row.instrument.currency,
      tone: indexBadgeState({
        session: indexPolling.session,
        source: row.source,
        time: row.time,
      }).tone,
    }));
    const quotes = indexQuotesData?.status === "ok" ? indexQuotesData.data.quotes : [];
    const csi300 = quotes.find((quote) => quote.symbol === CSI300_SYMBOL);
    if (csi300) {
      const previous = csi300.prevClose && csi300.prevClose > 0 ? csi300.prevClose : null;
      const changePercent =
        csi300.changePercent ?? (previous ? (csi300.price - previous) / previous : 0);
      tiles.push({
        symbol: CSI300_SYMBOL,
        name: t("home.desk.csi300"),
        price: csi300.price,
        changePercent,
        currency: "CNY",
        tone: indexBadgeState({
          session: indexPolling.session,
          source: csi300.time !== undefined ? "live" : "cached",
          time: csi300.time,
        }).tone,
      });
    }
    return tiles.slice(0, 4);
  }, [indexRows, indexQuotesData, indexPolling.session, t]);

  const pulse = useMemo<PulseRow[]>(() => {
    const series = sparklineQueryData?.status === "ok" ? sparklineQueryData.data.series : [];
    const tileBySymbol = new Map(indexTiles.map((tile) => [tile.symbol, tile]));
    const points = new Map<string, number[]>();
    for (const instrument of data?.indices ?? [])
      points.set(instrument.symbol, instrument.sparkline);
    for (const entry of series) points.set(entry.symbol, entry.points);
    const symbols = [...new Set([...tileBySymbol.keys(), ...series.map((entry) => entry.symbol)])];
    const rows: PulseRow[] = [];
    for (const symbol of symbols) {
      const values = points.get(symbol) ?? [];
      if (values.length < 2) continue;
      const tile = tileBySymbol.get(symbol);
      rows.push({
        symbol,
        name: tile?.name ?? symbol,
        changePercent: tile?.changePercent ?? 0,
        points: values,
      });
    }
    return rows;
  }, [data, sparklineQueryData, indexTiles]);

  const breadth = useMemo(
    () => resolveBreadth({ pools, boards: boardsQueryData, breadth: data?.breadth }),
    [pools, boardsQueryData, data],
  );
  const overviewAsOf = data?.asOf ?? null;
  const pulseSource = useMemo<DeskSource>(() => {
    if (sparklineQueryData?.status === "ok") return "api";
    if ((data?.indices ?? []).some((instrument) => instrument.sparkline.length >= 2)) {
      return "overview";
    }
    return "none";
  }, [sparklineQueryData, data]);
  const pulseAsOf =
    sparklineQueryData?.status === "ok"
      ? (sparklineQueryData.data.asOf ?? overviewAsOf)
      : overviewAsOf;
  const breadthAsOf = useMemo(() => {
    if (breadth.source === "pools") {
      for (const response of [
        limitUpQueryData,
        strongQueryData,
        brokenQueryData,
        limitDownQueryData,
      ]) {
        if (response?.status === "ok" && response.data.date) return response.data.date;
      }
      return null;
    }
    if (breadth.source === "boards") {
      return boardsQueryData?.status === "ok" ? boardsQueryData.data.tradingDate : null;
    }
    return data?.asOf ?? null;
  }, [
    breadth.source,
    limitUpQueryData,
    strongQueryData,
    brokenQueryData,
    limitDownQueryData,
    boardsQueryData,
    data,
  ]);

  /* Whole-market map first; the older pools/boards/movers heatmap is the
     labelled fallback while the industry sync is still landing. The map is
     painted with the market-cap weights the route publishes; when the payload
     has no caps the model falls back to float cap → turnover → equal squares and
     the toolbar names the basis it actually used. */
  const mapModel = useMemo(() => (map ? mapTreemapModel(map, { weight }) : null), [map, weight]);

  const treemap = useMemo<DeskTreemap>(() => {
    if (mapModel && mapModel.groups.length > 0) {
      return {
        groups: mapModel.groups,
        source: "api",
        asOf: map?.asOf || null,
        cached: map?.source !== "live",
      };
    }
    return resolveTreemap([treemapQueryData, watchlistTreemapQueryData], {
      pools,
      boards: boardsQueryData,
      overview: data,
    });
  }, [map, mapModel, treemapQueryData, watchlistTreemapQueryData, pools, boardsQueryData, data]);

  const mapReady = treemap.source === "api" && map !== null;
  const mapNodeCount = useMemo(
    () => treemap.groups.reduce((sum, group) => sum + group.nodes.length, 0),
    [treemap.groups],
  );

  /* The nine-bin width is the whole market (≈5,930 A-shares) on the live
     snapshot; only payloads whose total exceeds the painted tiles may be
     labelled 全市场, otherwise the older same-296-node breadth is shown. */
  const breadthWholeMarket = mapBreadthIsWholeMarket(map);
  const breadthHint = breadthWholeMarket
    ? t("home.map.wholeMarketHint", { count: map?.total ?? 0 })
    : t("home.map.widthHint");

  const breadthRows = useMemo(() => {
    const fromMap = mapBreadthRows(map?.breadth);
    if (fromMap.length > 0) return fromMap;
    return breadthRowsFromDeskBreadth(breadth.buckets);
  }, [map, breadth.buckets]);
  const breadthSource: DeskSource = map ? "api" : breadth.source;
  const breadthCached = map ? map.source !== "live" : isCachedSource(breadth.source);
  const breadthDataAsOf = map ? map.asOf || null : breadthAsOf;
  const breadthTotals = useMemo(
    () => mapBreadthTotals(map?.breadth ?? null, data?.breadth ?? null),
    [map, data],
  );

  const industryRows = useMemo(() => {
    if (map) {
      const fromMap = industryRowsFromMap(map.industries);
      if (fromMap.length > 0) return fromMap;
    }
    return industryRowsFromGroups(treemap.groups);
  }, [map, treemap.groups]);

  const biyingRows = limitUpQueryData?.status === "ok" ? limitUpQueryData.data.rows : [];
  const derivedRows =
    boardsQueryData?.status === "ok"
      ? boardsQueryData.data.limitUp.map((row) => ({
          symbol: row.symbol,
          name: row.name,
          price: row.price,
          changePercent: row.changePct,
          boardCount: row.consecutive,
        }))
      : [];
  const poolRows = biyingRows.length > 0 ? biyingRows : derivedRows;
  const poolSource: PoolSource = biyingRows.length > 0 ? "biying" : "derived";
  const poolSnapshotDate =
    biyingRows.length > 0 && limitUpQueryData?.status === "ok"
      ? limitUpQueryData.data.date
      : boardsQueryData?.status === "ok"
        ? boardsQueryData.data.tradingDate
        : null;
  const strongCount = strongQueryData?.status === "ok" ? strongQueryData.data.rows.length : null;
  const brokenCount = brokenQueryData?.status === "ok" ? brokenQueryData.data.rows.length : null;
  const poolStats: PoolStats = {
    limitUp: poolRows.length > 0 ? poolRows.length : null,
    broken: brokenCount,
    strong: strongCount,
  };

  const desk = activeDeskQueries([
    overview,
    indexQuotes,
    mapQuery,
    treemapQuery,
    watchlistTreemapQuery,
    sparklineQuery,
    boardsQuery,
    limitUpQuery,
    strongQuery,
    brokenQuery,
    limitDownQuery,
  ]);
  const refreshAll = desk.refresh;
  const deskFetching = desk.fetching;

  if (isPending) return <DashboardSkeleton frame={frame} />;

  if (isError) {
    return (
      <div className="page-shell py-20">
        <ErrorState error={error} onRetry={() => void refetch()} />
      </div>
    );
  }

  return (
    <>
      <DeskToolbar
        controls={controls}
        badge={
          stripBadge ? (
            <QuoteStatusBadge badge={stripBadge} time={stripTime} />
          ) : stripClock ? (
            <span className="num min-w-0 truncate text-[9px] leading-4 text-faint">
              {t("live.updated", { time: stripClock })}
            </span>
          ) : null
        }
        fetching={deskFetching}
        onRefresh={refreshAll}
      />

      <div
        data-market-grid
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 lg:grid lg:grid-cols-[270px_minmax(0,1fr)_320px] lg:grid-rows-[minmax(0,1fr)] min-[1440px]:grid-cols-[300px_minmax(0,1fr)_380px]"
      >
        <aside className="contents lg:order-1 lg:flex lg:min-h-0 lg:min-w-0 lg:flex-col lg:gap-1.5">
          <IndexPanel
            tiles={indexTiles}
            stripBadge={stripBadge}
            stripTime={stripTime}
            pulse={pulse}
            pulseSource={pulseSource}
            pulseAsOf={pulseAsOf}
            breadth={breadthRows}
            breadthAsOf={breadthDataAsOf}
            breadthSource={breadthSource}
            breadthCached={breadthCached}
            breadthHint={breadthHint}
            volume={data.totals.totalVolume ?? null}
            up={breadthTotals.up}
            down={breadthTotals.down}
            flat={breadthTotals.flat}
            tracked={data.totals.trackedInstruments}
            overviewAsOf={overviewAsOf}
          />
        </aside>

        <section className="order-5 flex min-h-0 min-w-0 flex-col lg:order-2">
          <DeskPanel
            title={t("home.desk.heatmap")}
            hint={
              mapReady
                ? // The legend must name the basis that was actually painted: a
                  // stored fallback without market caps used to claim 「面积 = 总市值」
                  // while drawing equal squares.
                  mapModel?.basis === "amount"
                  ? t("home.map.treemapHintAmount", { groups: treemap.groups.length })
                  : mapModel?.basis === "equal"
                    ? t("home.map.treemapHintEqual", { groups: treemap.groups.length })
                    : t("home.map.treemapHint", { groups: treemap.groups.length })
                : t("home.desk.heatmapHint")
            }
            badge={
              <SourceBadge source={treemap.source} asOf={treemap.asOf} cached={treemap.cached} />
            }
            className="min-h-0 flex-1"
            bodyClassName="flex min-h-0 flex-1 flex-col"
          >
            {realtimeSupported ? (
              <MapToolbar
                universe={mapUniverse}
                onUniverseChange={setMapUniverse}
                limit={MARKET_MAP_DEFAULT_LIMIT}
                asOf={treemap.asOf}
                groups={treemap.groups.length}
                nodes={mapNodeCount}
                fallbackBasis={mapReady && mapModel?.degraded ? mapModel.basis : null}
                mapReady={mapReady}
                pollSeconds={MAP_INTERVAL_MS / 1_000}
                polling={realtimeSupported && livePolling.polling}
                refreshing={deskFetching}
                onRefresh={refreshAll}
              />
            ) : null}
            <Treemap
              groups={treemap.groups}
              emptyLabel={t("home.desk.heatmapEmpty")}
              className="min-h-0 flex-1"
            />
          </DeskPanel>
        </section>

        <aside
          className={cn(
            "contents lg:order-3 lg:grid lg:min-h-0 lg:min-w-0 lg:gap-1.5",
            realtimeSupported && "lg:grid-rows-[minmax(0,1fr)_minmax(0,1fr)]",
          )}
        >
          {realtimeSupported ? (
            <PoolPanel
              rows={poolRows}
              source={poolSource}
              date={poolSnapshotDate}
              stats={poolStats}
            />
          ) : null}
          {/* Removing the home watchlist module hands its bottom row to this
              ranking: both right-column segments now split the full height. */}
          <IndustryRankPanel
            rows={industryRows}
            source={treemap.source}
            asOf={treemap.asOf}
            cached={treemap.cached}
          />
        </aside>
      </div>
    </>
  );
}

function DashboardSkeleton({ frame }: { frame: number | null }) {
  return (
    <div
      className="flex w-full flex-col gap-1.5 p-1.5"
      style={frame === null ? undefined : { height: frame }}
      aria-busy="true"
    >
      <div className="flex shrink-0 items-center gap-2">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-5 w-32" />
        <Skeleton className="ml-auto h-6 w-40 rounded-lg" />
      </div>
      <div className="grid min-h-0 flex-1 gap-1.5 lg:grid-cols-[270px_minmax(0,1fr)_320px] min-[1440px]:grid-cols-[300px_minmax(0,1fr)_380px]">
        <div className="flex min-h-0 flex-col gap-1.5">
          <Skeleton className="h-32 w-full rounded-lg" />
          <Skeleton className="min-h-0 flex-1 rounded-lg" />
          <Skeleton className="min-h-0 flex-1 rounded-lg" />
          <Skeleton className="h-12 w-full rounded-lg" />
        </div>
        <Skeleton className="min-h-[320px] rounded-lg lg:min-h-0" />
        <div className="hidden min-h-0 grid-rows-2 gap-1.5 lg:grid lg:grid-rows-[minmax(0,1fr)_minmax(0,1fr)]">
          <Skeleton className="rounded-lg" />
          <Skeleton className="rounded-lg" />
        </div>
      </div>
    </div>
  );
}
