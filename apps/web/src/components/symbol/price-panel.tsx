"use client";

import { formatPercent, formatPrice, type Interval, smaOverlays } from "@epoch/core";
import { Badge, Card, CardHeader, CardTitle, cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { LiveBadge } from "@/components/ui/live-badge";
import { apiErrorStatus, localizeApiError } from "@/lib/api-error";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { useLivePolling } from "@/lib/live";
import {
  candlesQuery,
  intradayQuery,
  type MinuteBarInterval,
  minuteBarsQuery,
} from "@/lib/queries";
import { estimateChipsAsOf } from "./chips-model";
import { ComparePanel } from "./compare-panel";
import {
  addDrawing,
  type Drawing,
  type DrawingKind,
  drawingStorageKey,
  parseDrawings,
  serializeDrawings,
} from "./drawing-model";
import { resolveFiveDayBaseline } from "./five-day-model";

const PriceChart = dynamic(
  () => import("@/components/charts/price-chart").then((module) => module.PriceChart),
  {
    ssr: false,
    loading: () => <div className="h-[300px] animate-pulse rounded-lg bg-panel/30 sm:h-[420px]" />,
  },
);

const IntradayChart = dynamic(
  () => import("./intraday-chart").then((module) => module.IntradayChart),
  {
    ssr: false,
    loading: () => <div className="h-[280px] animate-pulse rounded-lg bg-panel/30 sm:h-[400px]" />,
  },
);

const MinuteBarsChart = dynamic(
  () => import("./minute-bars-chart").then((module) => module.MinuteBarsChart),
  {
    ssr: false,
    loading: () => <div className="h-[280px] animate-pulse rounded-lg bg-panel/30 sm:h-[400px]" />,
  },
);

const FiveDayChart = dynamic(
  () => import("./five-day-chart").then((module) => module.FiveDayChart),
  {
    ssr: false,
    loading: () => <div className="h-[280px] animate-pulse rounded-lg bg-panel/30 sm:h-[400px]" />,
  },
);

type ChartTab = "intraday" | "fiveDay" | "daily" | "compare";
type IntradayPeriod = "today" | MinuteBarInterval;

/** Reader preference for the chip ladder drawn in the chart's right gutter. */
const CHIPS_PREF_KEY = "epoch.chart.chips";
/**
 * Reader preference for the opening-auction left panel. Same affordance as the
 * chip ladder: a durable on/off toggle, default on.
 */
const AUCTION_PREF_KEY = "epoch.chart.auction";

const CHART_TABS: Array<{ value: ChartTab; labelKey: TranslationKey }> = [
  { value: "intraday", labelKey: "symbol.tab.intraday" },
  { value: "fiveDay", labelKey: "symbol.tab.fiveDay" },
  { value: "daily", labelKey: "symbol.tab.daily" },
  { value: "compare", labelKey: "sym.tab.compare" },
];

const CANDLE_INTERVALS: Array<{ value: Interval; label: string }> = [
  { value: "1h", label: "1H" },
  { value: "1d", label: "1D" },
  { value: "1w", label: "1W" },
  { value: "1M", label: "1M" },
];

const INTRADAY_PERIODS: Array<{ value: IntradayPeriod; labelKey: TranslationKey }> = [
  { value: "today", labelKey: "symbol.intraday.today" },
  { value: "5m", labelKey: "symbol.intraday.period.5m" },
  { value: "15m", labelKey: "symbol.intraday.period.15m" },
  { value: "30m", labelKey: "symbol.intraday.period.30m" },
  { value: "60m", labelKey: "symbol.intraday.period.60m" },
];

const OVERLAYS = [
  { key: "sma20" as const, label: "SMA 20", color: "bg-accent" },
  { key: "sma50" as const, label: "SMA 50", color: "bg-up" },
  { key: "sma200" as const, label: "SMA 200", color: "bg-warning" },
  { key: "volume" as const, label: "VOL", color: "bg-muted" },
];

const DRAWING_TOOLS: Array<{ value: DrawingKind; labelKey: TranslationKey }> = [
  { value: "trend", labelKey: "sym.draw.trend" },
  { value: "horizontal", labelKey: "sym.draw.horizontal" },
  { value: "vertical", labelKey: "sym.draw.vertical" },
  { value: "rect", labelKey: "sym.draw.rectangle" },
  { value: "fibonacci", labelKey: "sym.draw.fibonacci" },
];

const SEGMENTED_CLASS =
  "m-0 flex min-w-0 items-center gap-0.5 rounded-md border border-border/70 bg-background/40 p-0.5";
const SEGMENT_CLASS = "rounded px-2 py-1 text-[11px] font-medium transition-colors sm:px-2.5";
const SEGMENT_IDLE = "text-muted hover:text-foreground";
const SEGMENT_ACTIVE = "bg-panel text-foreground shadow-sm";
const TOOL_CLASS =
  "inline-flex items-center gap-1 rounded-sm border px-1.5 py-[2px] text-[10px] transition-colors";

/**
 * The price-action card: one chart area with 分时 / 5日 / 日K / 对比 tabs.
 *
 * - 分时 is the default and holds today's intraday line plus the 5/15/30/60
 *   minute periods (multi-day look-back);
 * - 日K keeps the candle chart, intervals and SMA overlays, and adds the drawing
 *   toolbar; drawings are persisted per symbol in `localStorage`;
 * - 对比 overlays up to four symbols on a normalised percentage axis.
 *
 * Each branch owns its own query, so an endpoint that is missing or failing only
 * replaces this card's body; the rest of the symbol page keeps rendering. The
 * five-level order book moved to the page's right column so it is always visible.
 */
function CostProfile({
  snapshot,
  height,
  band,
}: {
  snapshot: NonNullable<ReturnType<typeof estimateChipsAsOf>>;
  height: number;
  band: string;
}) {
  const d = snapshot.distribution;
  if (!d) return null;
  const bins = d.bins;
  const max = Math.max(...bins.map((b) => b.weight));
  if (!max) return null;
  const range = band === "90" ? d.cost90 : d.cost70;
  return (
    <div
      data-chip-ladder="true"
      className="flex w-[16%] max-w-40 shrink-0 flex-col border-l border-border/60 px-1 text-[10px] text-muted"
      style={{ height }}
    >
      <span>{bins.at(-1)?.price.toFixed(2)}</span>
      <svg
        role="img"
        aria-label={snapshot.date}
        className="min-h-0 w-full flex-1"
        viewBox={`0 0 100 ${bins.length}`}
        preserveAspectRatio="none"
      >
        <title>{snapshot.date}</title>
        {bins.map((b, i) => (
          <rect
            key={b.price}
            x={0}
            y={bins.length - i - 1}
            width={(98 * b.weight) / max}
            height={1.02}
            fill="currentColor"
            className={b.price <= snapshot.close ? "text-up" : "text-down"}
            opacity={b.price >= range.low && b.price <= range.high ? 0.83 : 0.3}
          >
            <title>
              {b.price.toFixed(2)} · {(100 * b.weight).toFixed(2)}%
            </title>
          </rect>
        ))}
      </svg>
      <span>{bins[0]?.price.toFixed(2)}</span>
    </div>
  );
}
export function PricePanel({
  symbol,
  currency,
  fallbackPrevClose,
  floatShares,
  compact = false,
  defaultTab = "intraday",
  height,
}: {
  symbol: string;
  currency: string;
  /**
   * Free-float shares (inferred from the vendor's float market cap) used by the
   * as-of chip estimate drawn in the chart's right gutter.
   */
  floatShares?: number | null;
  /**
   * Yesterday's close from the profile/quote block. The intraday endpoint omits
   * `prevClose` when the vendor does not print it, and the chart still needs the
   * baseline line and the % change reference without faking one.
   */
  fallbackPrevClose?: number;
  /**
   * 自选面板的窄卡片变体：同样的标签页/画线/筹码，只把高度调小、去掉
   * 「对比」以避免嵌套分图。**不是另一套图表**——
   * 个股页与自选页渲染的是同一个组件，避免两处各自演化。
   */
  compact?: boolean;
  /** 初始页签；自选默认「分时（当日）」，个股页也是。 */
  defaultTab?: ChartTab;
  /** 显式图表高度（自选面板按网格单元量出后传入）；缺省用组件的自适应高度。 */
  height?: number;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<ChartTab>(defaultTab);
  const [period, setPeriod] = useState<IntradayPeriod>("today");
  const [interval, setIntervalValue] = useState<Interval>("1d");
  const [overlays, setOverlays] = useState({
    sma20: true,
    sma50: true,
    sma200: false,
    volume: true,
  });
  const [drawings, setDrawings] = useState<Drawing[]>([]);
  const [tool, setTool] = useState<DrawingKind | null>(null);
  const [candleHeight, setCandleHeight] = useState(420);
  // Chip ladder on the right of the daily chart: open/closed and the day it shows.
  // The toggle is a durable reader preference; the date is per session.
  const [chipsOpen, setChipsOpen] = useState(true);
  const [auctionOpen, setAuctionOpen] = useState(!compact);
  const [chipsDate, setChipsDate] = useState<string | null>(null);
  // Which cost band the ladder highlights (同花顺也提供 90% / 70% 两档).
  const [chipBand, setChipBand] = useState<"90" | "70">("90");
  const [intradayHeight, setIntradayHeight] = useState(400);

  useEffect(() => {
    const update = () => {
      const narrow = window.innerWidth < 640;
      if (compact) {
        setCandleHeight(narrow ? 220 : 280);
        setIntradayHeight(narrow ? 200 : 250);
      } else {
        setCandleHeight(narrow ? 300 : 420);
        setIntradayHeight(narrow ? 280 : 400);
      }
    };
    update();
    window.addEventListener("resize", update);

    return () => window.removeEventListener("resize", update);
  }, [compact]);

  // compact：调用方从「面板网格单元」量出高度传进来（图表无法影响该值，避免反馈环）。
  const candleChartHeight = height ?? candleHeight;
  const intradayChartHeight = height ?? intradayHeight;

  useEffect(() => {
    const stored = window.localStorage.getItem(CHIPS_PREF_KEY);
    if (stored === "0") setChipsOpen(false);
    if (window.localStorage.getItem(AUCTION_PREF_KEY) === "0" || window.innerWidth < 768)
      setAuctionOpen(false);
  }, []);

  const toggleAuction = () => {
    setAuctionOpen((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(AUCTION_PREF_KEY, next ? "1" : "0");
      } catch {
        // A blocked localStorage only loses the preference, not the feature.
      }
      return next;
    });
  };

  const toggleChips = () => {
    setChipsOpen((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(CHIPS_PREF_KEY, next ? "1" : "0");
      } catch {
        // A blocked localStorage only loses the preference, not the feature.
      }
      return next;
    });
  };

  // Drawings are per symbol and live in localStorage; a missing/corrupt entry is
  // an empty canvas, never an error.
  useEffect(() => {
    setDrawings(parseDrawings(window.localStorage.getItem(drawingStorageKey(symbol))));
    setTool(null);
  }, [symbol]);

  const persistDrawings = (next: Drawing[]) => {
    setDrawings(next);
    try {
      window.localStorage.setItem(drawingStorageKey(symbol), serializeDrawings(next));
    } catch {
      // A full/blocked localStorage must not break the chart; the canvas keeps
      // the in-memory drawings for this session.
    }
  };

  const candles = useQuery(candlesQuery(symbol, tab === "daily" ? interval : "1d", 500));
  /**
   * SMA overlays are a pure function of the candles we already render, so they are
   * computed here (same `smaOverlays` helper the API uses). That removes one
   * round trip and a ~190KB payload from every symbol page.
   */
  const overlaySeries = useMemo(() => smaOverlays(candles.data?.candles ?? []), [candles.data]);

  /**
   * One minute-bar query feeds both the 5/15/30/60 periods and the five-day
   * view: the five-day tab is the 5-minute series seen end to end (240 bars ≈
   * five sessions), so switching between them reuses the same cache entry.
   */
  const minuteInterval: MinuteBarInterval | null =
    tab === "fiveDay" ? "5m" : period === "today" ? null : period;
  /**
   * The intraday tape refreshes every 15 s and minute bars every 30 s, and only
   * while the chart that shows them is actually mounted: the daily/compare
   * branches never poll, and `useLivePolling` additionally pauses on a hidden tab
   * or a closed session. The chart component updates the last bar in place, so a
   * refresh never rebuilds the canvas or resets the user's zoom.
   */
  const intradayPolling = useLivePolling("intraday");
  const minutePolling = useLivePolling("minute-bars");
  const showToday = tab === "intraday" && minuteInterval === null;
  const showMinuteBars = (tab === "intraday" || tab === "fiveDay") && minuteInterval !== null;
  const intraday = useQuery(
    intradayQuery(symbol, {
      enabled: showToday && intradayPolling.visible,
      refetchInterval: showToday ? intradayPolling.refetchInterval : false,
    }),
  );
  const minuteBars = useQuery(
    minuteBarsQuery(symbol, minuteInterval ?? "5m", 240, {
      enabled: showMinuteBars && minutePolling.visible,
      refetchInterval: showMinuteBars ? minutePolling.refetchInterval : false,
    }),
  );

  const intradayBlock = intraday.data;
  const intradayData = intradayBlock?.status === "ok" ? intradayBlock.data : undefined;
  const minuteBlock = minuteBars.data;
  const minuteData = minuteBlock?.status === "ok" ? minuteBlock.data : undefined;
  const fiveDayBars = minuteData?.bars ?? [];
  const fiveDayBaseline = resolveFiveDayBaseline(fiveDayBars, candles.data?.candles ?? []);
  const periodLabel = INTRADAY_PERIODS.find((item) => item.value === period)?.labelKey;

  const badge =
    tab === "daily"
      ? interval.toUpperCase()
      : tab === "compare"
        ? t("sym.tab.compare")
        : tab === "fiveDay"
          ? t("symbol.tab.fiveDay")
          : t(periodLabel ?? "symbol.intraday.today");

  const fiveDayCount = (() => {
    if (!minuteData) return 0;
    const dates = new Set<string>();
    for (const bar of minuteData.bars) dates.add(bar.time.slice(0, 10));
    return dates.size;
  })();

  const statusText = (() => {
    if (tab === "compare") return "";
    if (tab === "daily") {
      if (candles.data) {
        return `${t("symbol.bars", { count: candles.data.candles.length })} · ${t("symbol.synthetic")}`;
      }
      return candles.isPending ? t("common.loading") : "";
    }
    if (tab === "fiveDay") {
      if (minuteData) {
        return t("symbol.fiveDay.range", {
          count: minuteData.bars.length,
          days: fiveDayCount,
        });
      }
      return minuteBars.isPending ? t("common.loading") : "";
    }
    if (minuteInterval !== null) {
      if (minuteData) return t("symbol.bars", { count: minuteData.bars.length });
      return minuteBars.isPending ? t("common.loading") : "";
    }
    if (intradayData && intradayData.points.length > 0) {
      return t("symbol.intraday.summary", {
        date: intradayData.date,
        count: intradayData.points.length,
      });
    }
    return intraday.isPending ? t("common.loading") : "";
  })();

  /** Freshest fetch instant of the branch that is actually polling (if any). */
  const liveAsOf = (() => {
    if (showToday && intradayBlock?.status === "ok") return intraday.dataUpdatedAt || null;
    if (showMinuteBars && minuteBlock?.status === "ok") return minuteBars.dataUpdatedAt || null;
    return null;
  })();

  /**
   * 筹码峰 as of one trading day, for the chart's right gutter.
   *
   * Moving the selected date re-runs the same estimate with a shorter window — no
   * server call and no second source of truth. Only the daily candle tab has a
   * price axis to align with, so every other tab passes `null`.
   */
  const chipsSupported = tab === "daily" ? interval === "1d" : tab === "fiveDay" || showToday;
  const referenceDate =
    tab === "daily"
      ? chipsDate
      : tab === "fiveDay"
        ? fiveDayBars.at(-1)?.time.slice(0, 10)
        : intradayData?.date;
  const chipsAsOf = useMemo(() => {
    if (!chipsOpen || !chipsSupported) return null;
    return estimateChipsAsOf({
      candles: candles.data?.candles ?? [],
      floatShares: floatShares ?? null,
      date: referenceDate ?? null,
    });
  }, [chipsOpen, candles.data, referenceDate, floatShares, chipsSupported]);

  const dailyBody = (
    <>
      {candles.isPending ? (
        <div
          className="animate-pulse rounded-lg bg-panel/30"
          style={{ height: candleChartHeight }}
        />
      ) : candles.isError ? (
        <ChartState
          height={candleChartHeight}
          title={t("common.feedDropped")}
          onRetry={() => void candles.refetch()}
        />
      ) : (candles.data?.candles.length ?? 0) === 0 ? (
        <ChartState
          height={candleChartHeight}
          title={t("sym.chart.noHistory")}
          note={t("sym.chart.noHistoryNote")}
          onRetry={() => void candles.refetch()}
        />
      ) : (
        <PriceChart
          candles={candles.data?.candles ?? []}
          indicatorOverlays={overlaySeries}
          interval={interval}
          currency={currency}
          overlays={overlays}
          height={candleChartHeight}
          drawings={drawings}
          tool={tool}
          onDrawingComplete={(drawing) => {
            persistDrawings(addDrawing(drawings, drawing));
          }}
          chips={chipsAsOf?.distribution?.bins ?? null}
          chipsAsOf={chipsAsOf?.date ?? null}
          chipsClose={chipsAsOf?.close ?? null}
          chipsBand={
            chipBand === "90"
              ? (chipsAsOf?.distribution?.cost90 ?? null)
              : (chipsAsOf?.distribution?.cost70 ?? null)
          }
          onCandleClick={(date) => setChipsDate(date)}
        />
      )}
    </>
  );

  const intradayChartBody = (() => {
    if (minuteInterval !== null) {
      if (minuteBars.isPending) {
        return (
          <div
            className="animate-pulse rounded-lg bg-panel/30"
            style={{ height: intradayChartHeight }}
          />
        );
      }
      if (minuteBars.isError) {
        // A 404 means the route is not deployed yet, which is the same
        // "temporarily unavailable" state as a 200 `unavailable` envelope.
        const notDeployed = apiErrorStatus(minuteBars.error) === 404;
        return (
          <ChartState
            height={intradayChartHeight}
            title={notDeployed ? t("symbol.minute.unavailable") : t("symbol.minute.error")}
            note={
              notDeployed
                ? t("symbol.minute.unavailableNote")
                : localizeApiError(minuteBars.error, t).message
            }
            onRetry={() => void minuteBars.refetch()}
          />
        );
      }
      if (!minuteBlock || minuteBlock.status === "unavailable") {
        return (
          <ChartState
            height={intradayChartHeight}
            title={t("symbol.minute.unavailable")}
            note={minuteBlock?.note ?? t("symbol.minute.unavailableNote")}
            onRetry={() => void minuteBars.refetch()}
          />
        );
      }
      if (!minuteData || minuteData.bars.length === 0) {
        return (
          <ChartState
            height={intradayChartHeight}
            title={t("symbol.minute.empty")}
            onRetry={() => void minuteBars.refetch()}
          />
        );
      }
      return (
        <MinuteBarsChart
          bars={minuteData.bars}
          interval={minuteData.interval}
          currency={currency}
          height={intradayChartHeight}
        />
      );
    }

    if (intraday.isPending) {
      return (
        <div
          className="animate-pulse rounded-lg bg-panel/30"
          style={{ height: intradayChartHeight }}
        />
      );
    }
    if (intraday.isError) {
      const notDeployed = apiErrorStatus(intraday.error) === 404;
      return (
        <ChartState
          height={intradayChartHeight}
          title={notDeployed ? t("symbol.intraday.unavailable") : t("symbol.intraday.error")}
          note={
            notDeployed
              ? t("symbol.intraday.unavailableNote")
              : localizeApiError(intraday.error, t).message
          }
          onRetry={() => void intraday.refetch()}
          onShowDaily={() => setTab("daily")}
        />
      );
    }
    if (!intradayBlock || intradayBlock.status === "unavailable") {
      return (
        <ChartState
          height={intradayChartHeight}
          title={t("symbol.intraday.unavailable")}
          note={intradayBlock?.note ?? t("symbol.intraday.unavailableNote")}
          onRetry={() => void intraday.refetch()}
          onShowDaily={() => setTab("daily")}
        />
      );
    }
    if (!intradayData || intradayData.points.length === 0) {
      return (
        <ChartState
          height={intradayChartHeight}
          title={t("symbol.intraday.empty")}
          onRetry={() => void intraday.refetch()}
          onShowDaily={() => setTab("daily")}
        />
      );
    }
    return (
      <IntradayChart
        points={intradayData.points}
        prevClose={intradayData.prevClose ?? fallbackPrevClose}
        currency={currency}
        height={intradayChartHeight}
        auction={intradayData.auction ?? null}
        auctionOpen={auctionOpen}
      />
    );
  })();

  const fiveDayBody = (() => {
    if (minuteBars.isPending) {
      return (
        <div
          className="animate-pulse rounded-lg bg-panel/30"
          style={{ height: intradayChartHeight }}
        />
      );
    }
    if (minuteBars.isError) {
      const notDeployed = apiErrorStatus(minuteBars.error) === 404;
      return (
        <ChartState
          height={intradayChartHeight}
          title={notDeployed ? t("symbol.fiveDay.unavailable") : t("symbol.fiveDay.error")}
          note={
            notDeployed
              ? t("symbol.fiveDay.unavailableNote")
              : localizeApiError(minuteBars.error, t).message
          }
          onRetry={() => void minuteBars.refetch()}
        />
      );
    }
    if (!minuteBlock || minuteBlock.status === "unavailable") {
      return (
        <ChartState
          height={intradayChartHeight}
          title={t("symbol.fiveDay.unavailable")}
          note={minuteBlock?.note ?? t("symbol.fiveDay.unavailableNote")}
          onRetry={() => void minuteBars.refetch()}
        />
      );
    }
    if (fiveDayBars.length === 0) {
      return (
        <ChartState
          height={intradayChartHeight}
          title={t("symbol.fiveDay.empty")}
          onRetry={() => void minuteBars.refetch()}
        />
      );
    }
    return (
      <FiveDayChart
        bars={fiveDayBars}
        baseline={fiveDayBaseline}
        currency={currency}
        height={intradayChartHeight}
      />
    );
  })();

  /**
   * 分时源被限流/不可用时，页面不能变成一块空白：日 K 走的是本地库，几乎总在。
   * 这里回落到日 K 并显式说明，比让默认视图白屏诚实得多。
   */
  const intradayDown = intradayBlock?.status === "unavailable";
  const showDailyFallback = showToday && intradayDown && (candles.data?.candles.length ?? 0) > 0;

  const compareBody = <ComparePanel symbol={symbol} height={candleChartHeight} />;

  return (
    <Card className={compact ? "flex min-h-0 flex-1 flex-col" : undefined}>
      <CardHeader className="flex-wrap items-center gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <CardTitle>{t("symbol.priceAction")}</CardTitle>
          <Badge variant="neutral">{badge}</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className={SEGMENTED_CLASS} role="tablist" aria-label={t("symbol.chart.view")}>
            {(compact ? CHART_TABS.filter((item) => item.value !== "compare") : CHART_TABS).map(
              (item) => {
                const active = tab === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setTab(item.value)}
                    className={cn(SEGMENT_CLASS, active ? SEGMENT_ACTIVE : SEGMENT_IDLE)}
                  >
                    {t(item.labelKey)}
                  </button>
                );
              },
            )}
          </div>

          {tab === "daily" ? (
            <fieldset className={SEGMENTED_CLASS} aria-label={t("symbol.interval")}>
              {CANDLE_INTERVALS.map((item) => {
                const active = interval === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setIntervalValue(item.value)}
                    className={cn(SEGMENT_CLASS, active ? SEGMENT_ACTIVE : SEGMENT_IDLE)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </fieldset>
          ) : tab === "intraday" ? (
            <fieldset className={SEGMENTED_CLASS} aria-label={t("symbol.intraday.periodLabel")}>
              {INTRADAY_PERIODS.map((item) => {
                const active = period === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setPeriod(item.value)}
                    className={cn(SEGMENT_CLASS, active ? SEGMENT_ACTIVE : SEGMENT_IDLE)}
                  >
                    {t(item.labelKey)}
                  </button>
                );
              })}
            </fieldset>
          ) : null}
        </div>
      </CardHeader>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-2 py-1">
        {tab === "daily" ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {OVERLAYS.map((overlay) => {
                const active = overlays[overlay.key];
                return (
                  <button
                    key={overlay.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      setOverlays((current) => ({
                        ...current,
                        [overlay.key]: !current[overlay.key],
                      }))
                    }
                    className={cn(
                      TOOL_CLASS,
                      active
                        ? "border-border bg-panel/70 text-foreground"
                        : "border-border/60 bg-transparent text-faint hover:text-muted",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        overlay.color,
                        !active && "opacity-40",
                      )}
                    />
                    {overlay.label}
                  </button>
                );
              })}
            </div>
            <span className="mx-0.5 h-3 w-px bg-border/70" aria-hidden />
            <fieldset
              className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
              aria-label={t("sym.draw.title")}
            >
              {DRAWING_TOOLS.map((item) => {
                const active = tool === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTool(active ? null : item.value)}
                    className={cn(
                      TOOL_CLASS,
                      active
                        ? "border-accent/60 bg-accent/10 text-accent"
                        : "border-border/60 bg-transparent text-faint hover:text-muted",
                    )}
                  >
                    {t(item.labelKey)}
                  </button>
                );
              })}
              <button
                type="button"
                disabled={drawings.length === 0}
                onClick={() => {
                  persistDrawings([]);
                  setTool(null);
                }}
                className={cn(
                  TOOL_CLASS,
                  "border-border/60 bg-transparent text-faint hover:text-foreground disabled:opacity-40",
                )}
              >
                {t("sym.draw.clear")}
              </button>
              <span className="num text-[9px] text-faint">
                {t("sym.draw.count", { count: drawings.length })}
              </span>
            </fieldset>
          </div>
        ) : tab === "compare" ? (
          <span className="text-[10px] leading-relaxed text-faint">{t("sym.compare.hint")}</span>
        ) : tab === "fiveDay" ? (
          <span className="text-[10px] leading-relaxed text-faint">{t("symbol.fiveDay.hint")}</span>
        ) : (
          <span className="text-[10px] leading-relaxed text-faint">
            {t("symbol.intraday.historyHint")}
          </span>
        )}
        <span className="flex min-w-0 items-center justify-end gap-2 text-[10px] text-faint">
          {/* 开盘竞价：图的左侧明细栏，与筹码峰同级的开关。 */}
          {showToday && intradayData?.auction !== undefined ? (
            <button
              type="button"
              aria-pressed={auctionOpen}
              onClick={toggleAuction}
              className={cn(
                TOOL_CLASS,
                auctionOpen
                  ? "border-accent/60 bg-accent/10 text-accent"
                  : "border-border/60 bg-transparent text-faint hover:text-muted",
              )}
            >
              {t("symbol.intraday.auctionToggle")}
            </button>
          ) : null}
          {/* 筹码峰：画在图的右侧、与价格轴同高；点 K 线可切到该交易日的形态。 */}
          {chipsSupported && (
            <button
              type="button"
              aria-pressed={chipsOpen}
              onClick={toggleChips}
              className={cn(
                TOOL_CLASS,
                chipsOpen
                  ? "border-accent/60 bg-accent/10 text-accent"
                  : "border-border/60 bg-transparent text-faint hover:text-muted",
              )}
            >
              {t("sym.chips.chartToggle")}
            </button>
          )}
          {chipsOpen && chipsSupported ? (
            <span className="num inline-flex items-center gap-1 text-[9px] text-faint">
              {t("sym.chips.chartAsOf", { date: chipsAsOf?.date ?? "—" })}
              {tab === "daily" && chipsDate !== null ? (
                <button
                  type="button"
                  onClick={() => setChipsDate(null)}
                  className="rounded-sm border border-border/60 px-1 text-[8px] text-muted hover:text-foreground"
                >
                  {t("sym.chips.chartLatest")}
                </button>
              ) : null}
            </span>
          ) : null}
          {tab === "daily" ? (
            <span className="truncate text-[9px]">{t("sym.draw.hint")}</span>
          ) : null}
          {liveAsOf !== null ? <LiveBadge asOf={liveAsOf} showTime={false} /> : null}
          <span className="max-w-[46ch] truncate">{statusText}</span>
        </span>
      </div>
      <div className={compact ? "min-h-0 flex-1 overflow-hidden p-1.5" : "p-1.5"}>
        <div className="flex min-w-0">
          <div className="min-w-0 flex-1">
            {showDailyFallback && (
              <p className="mb-1 text-[10px] leading-relaxed text-warning">
                {t("sym.intraday.fallbackDaily")}
              </p>
            )}
            {tab === "daily" || showDailyFallback
              ? dailyBody
              : tab === "compare"
                ? compareBody
                : tab === "fiveDay"
                  ? fiveDayBody
                  : intradayChartBody}
          </div>
          {chipsAsOf?.distribution &&
            !showDailyFallback &&
            ((showToday && intradayData) || (tab === "fiveDay" && fiveDayBars.length > 0)) && (
              <CostProfile snapshot={chipsAsOf} height={intradayChartHeight} band={chipBand} />
            )}
        </div>
      </div>
      {chipsOpen && chipsAsOf?.distribution ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 px-2 py-1 text-[9px]">
          <div className="flex overflow-hidden rounded border border-border/70">
            {(["90", "70"] as const).map((band) => (
              <button
                key={band}
                type="button"
                aria-pressed={chipBand === band}
                onClick={() => setChipBand(band)}
                className={cn(
                  "px-1.5 py-0.5 text-[9px] transition-colors",
                  chipBand === band
                    ? "bg-panel/80 text-foreground"
                    : "text-faint hover:text-foreground",
                )}
              >
                {t(band === "90" ? "sym.chips.band90" : "sym.chips.band70")}
              </button>
            ))}
          </div>
          <span className="inline-flex items-baseline gap-1">
            <span className="text-faint">{t("sym.chips.profit")}</span>
            <span className="num text-down">
              {formatPercent(chipsAsOf.distribution.profitRatio)}
            </span>
          </span>
          <span className="inline-flex items-baseline gap-1">
            <span className="text-faint">{t("sym.chips.average")}</span>
            <span className="num text-muted">
              {formatPrice(chipsAsOf.distribution.averageCost, currency)}
            </span>
          </span>
          <span className="inline-flex items-baseline gap-1">
            <span className="text-faint">{t("sym.chips.range")}</span>
            <span className="num text-muted">
              {formatPrice(
                (chipBand === "90" ? chipsAsOf.distribution.cost90 : chipsAsOf.distribution.cost70)
                  .low,
                currency,
              )}
              –
              {formatPrice(
                (chipBand === "90" ? chipsAsOf.distribution.cost90 : chipsAsOf.distribution.cost70)
                  .high,
                currency,
              )}
            </span>
          </span>
          <span className="inline-flex items-baseline gap-1">
            <span className="text-faint">{t("sym.chips.concentration90")}</span>
            <span className="num text-muted">
              {formatPercent(
                chipBand === "90"
                  ? chipsAsOf.distribution.concentration90
                  : chipsAsOf.distribution.concentration70,
              )}
            </span>
          </span>
          <span className="ml-auto text-faint">{t("sym.chips.estimated")}</span>
        </div>
      ) : null}
    </Card>
  );
}

function ChartState({
  height,
  title,
  note,
  onRetry,
  onShowDaily,
}: {
  height: number;
  title: string;
  note?: string;
  onRetry?: () => void;
  onShowDaily?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="flex flex-col items-center justify-center gap-2 rounded-lg border border-border/60 px-4 text-center"
      style={{ minHeight: Math.min(height, 220) }}
      role="status"
    >
      <p className="text-xs text-muted">{title}</p>
      {note ? <p className="max-w-[42ch] text-[10px] leading-relaxed text-faint">{note}</p> : null}
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        {onShowDaily ? (
          <button
            type="button"
            onClick={onShowDaily}
            className="rounded border border-border/80 px-2.5 py-1 text-[11px] text-muted transition-colors hover:text-foreground"
          >
            {t("symbol.intraday.switchToDaily")}
          </button>
        ) : null}
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="rounded border border-border/80 px-2.5 py-1 text-[11px] text-muted transition-colors hover:text-foreground"
          >
            {t("common.retry")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
