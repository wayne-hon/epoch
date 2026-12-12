"use client";

import { formatPercent, formatPrice, formatVolume } from "@epoch/core";
import { cn } from "@epoch/ui";
import {
  createChart,
  type HistogramData,
  HistogramSeries,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  LineSeries,
  LineStyle,
  type LogicalRange,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { IntradayPoint } from "@/lib/queries";
import { useTheme } from "@/lib/theme";
import {
  AUCTION_STRIP_WIDTH,
  AuctionSideStrip,
  type CloseAuctionGeometry,
  type OpenAuctionGeometry,
} from "./auction-side-strip";
import { type ChartPalette, chartOptions, readChartPalette, volumeColor } from "./chart-palette";
import {
  buildIntradayRows,
  type IntradayRow,
  intradayAxisTicks,
  intradayTone,
} from "./intraday-model";
import { hasNumber, quoteToneClass } from "./tone";

interface IntradayChartProps {
  /** Estimated chip ladder drawn in the right gutter (same price axis). */
  chips?: readonly { price: number; weight: number }[] | null;
  chipsAsOf?: string | null;
  chipsClose?: number | null;
  /** Highlighted cost band (90% or 70% of the chips). */
  chipsBand?: { low: number; high: number } | null;

  points: IntradayPoint[];
  prevClose?: number;
  currency: string;
  height: number;
  /**
   * Reader preference for the opening-auction detail panel (left gutter, same
   * affordance as the chip ladder). Defaults to on.
   */
  auctionOpen?: boolean;
  /**
   * Persisted 09:25 / 15:00 auction prints for the same day (from our capture
   * table). Absent when the day has not been captured — the chart then shows
   * only the live line, never a guessed auction price.
   */
  auction?: {
    date: string;
    source: string;
    live?: boolean;
    open?: {
      time: string;
      price: number;
      volume: number;
      curve?: Array<{ time: string; price: number; volume: number }>;
      book?: Array<{
        at: string;
        bid1Volume?: number;
        ask1Volume?: number;
      }>;
    };
    close?: {
      time: string;
      price: number;
      volume: number;
      book?: Array<{
        at: string;
        bid1Volume?: number;
        ask1Volume?: number;
      }>;
    };
  } | null;
}

interface ChartTooltip {
  x: number;
  y: number;
  row: IntradayRow;
}

const TOOLTIP_WIDTH = 152;

function toTime(row: IntradayRow): UTCTimestamp {
  return row.time as UTCTimestamp;
}

import { disposeChart } from "@/components/charts/chips-primitive";
import { useChipsOverlay } from "@/components/charts/use-chips-overlay";
/**
 * Today's A-share intraday chart: price line + volume-weighted average line +
 * yesterday-close baseline + volume histogram.
 *
 * The x axis is a collapsed session axis (see `intraday-model.ts`), so lunch
 * never becomes a gap. The labels are rendered as HTML below the canvas — that
 * keeps them crisp at 390 px and lets the canvas use the full width for prices.
 * The price line and the tooltip follow the A-share convention (red up, green
 * down); every colour comes from `chart-palette.ts`, i.e. from the tokens.
 */
export function IntradayChart({
  points,
  prevClose,
  currency,
  height,
  chips = null,
  chipsAsOf = null,
  chipsClose = null,
  chipsBand = null,
  auction = null,
  auctionOpen = true,
}: IntradayChartProps) {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const light = resolvedTheme === "light";

  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const priceRef = useRef<ISeriesApi<"Line"> | null>(null);
  const averageRef = useRef<ISeriesApi<"Line"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const priceLineRef = useRef<IPriceLine | null>(null);
  const auctionLinesRef = useRef<IPriceLine[]>([]);
  const paletteRef = useRef<ChartPalette | null>(null);
  const rowsRef = useRef<Map<number, IntradayRow>>(new Map());
  const translateRef = useRef(t);
  translateRef.current = t;
  /**
   * Zoom preservation across a 15 s data refresh: the first payload fits the
   * content, every later payload restores the previous logical range, so the
   * user's pan/zoom survives and the chart is never torn down. The range is
   * reset when the canvas is recreated (theme/height) or when the series shrinks
   * (a new trading day arrived).
   */
  const fittedRef = useRef(false);
  const rowCountRef = useRef(0);
  const visibleRangeRef = useRef<LogicalRange | null>(null);

  const [palette, setPalette] = useState<ChartPalette | null>(null);
  const [priceScaleWidth, setPriceScaleWidth] = useState(0);
  const [tooltip, setTooltip] = useState<ChartTooltip | null>(null);

  const rows = useMemo(() => buildIntradayRows(points, prevClose), [points, prevClose]);
  const ticks = useMemo(() => intradayAxisTicks(rows), [rows]);
  /**
   * 竞价侧栏的几何：直接用图表自身坐标（priceToCoordinate / volumeToCoordinate），
   * 所以竞价参考价与当日分时共用同一条价格轴，缩放时也会跟着重算。
   */
  const [auctionGeometry, setAuctionGeometry] = useState<{
    open: OpenAuctionGeometry;
    close: CloseAuctionGeometry;
  } | null>(null);

  const baseline = hasNumber(prevClose) && prevClose > 0 ? prevClose : undefined;
  const lastPrice = rows.at(-1)?.price;
  const trendTone =
    hasNumber(lastPrice) && baseline !== undefined ? intradayTone(lastPrice, baseline) : "flat";

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const nextPalette = readChartPalette(container);
    paletteRef.current = nextPalette;
    setPalette(nextPalette);

    const chart = createChart(container, {
      ...chartOptions(nextPalette, { height }),
      width: container.clientWidth,
    });

    const priceSeries = chart.addSeries(LineSeries, {
      color: nextPalette.up,
      lineWidth: 2,
      priceLineVisible: false,
      // The header carries the live price; hiding the axis last-value label
      // keeps the previous-close baseline label readable.
      lastValueVisible: false,
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 3,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });
    const averageSeries = chart.addSeries(LineSeries, {
      color: nextPalette.average,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: { type: "volume" },
      priceLineVisible: false,
      lastValueVisible: false,
    });
    // Tighter panes: the previous 0.82 left a dead band between price and
    // volume that read as empty space at the bottom of the chart.
    chart.priceScale("volume").applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });
    chart.priceScale("right").applyOptions({ scaleMargins: { top: 0.08, bottom: 0.24 } });

    chartRef.current = chart;
    priceRef.current = priceSeries;
    averageRef.current = averageSeries;
    volumeRef.current = volumeSeries;
    fittedRef.current = false;
    rowCountRef.current = 0;
    visibleRangeRef.current = null;

    chart.subscribeCrosshairMove((param) => {
      const time = param.time;
      if (!param.point || time === undefined) {
        setTooltip(null);
        return;
      }
      const row = rowsRef.current.get(time as number);
      setTooltip(row ? { x: param.point.x, y: param.point.y, row } : null);
    });

    let frame = 0;
    const scheduleMeasure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setPriceScaleWidth(chart.priceScale("right").width());
        chart.applyOptions({ width: container.clientWidth });
      });
    };

    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth });
      scheduleMeasure();
    });
    observer.observe(container);
    scheduleMeasure();

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      disposeChart(chart);
      chartRef.current = null;
      priceRef.current = null;
      averageRef.current = null;
      volumeRef.current = null;
      priceLineRef.current = null;
    };
  }, [height, light]);

  useEffect(() => {
    const chart = chartRef.current;
    const priceSeries = priceRef.current;
    const averageSeries = averageRef.current;
    const volumeSeries = volumeRef.current;
    const currentPalette = paletteRef.current;
    if (!chart || !priceSeries || !averageSeries || !volumeSeries || !currentPalette) {
      return;
    }

    rowsRef.current = new Map(rows.map((row) => [row.time, row]));
    const timeScale = chart.timeScale();
    const previousRange = visibleRangeRef.current;
    const previousCount = rowCountRef.current;
    const firstPaint = !fittedRef.current || previousCount === 0;

    const lineColor =
      trendTone === "down"
        ? currentPalette.down
        : trendTone === "up"
          ? currentPalette.up
          : currentPalette.neutral;
    priceSeries.applyOptions({ color: lineColor });
    priceSeries.setData(rows.map((row) => ({ time: toTime(row), value: row.price })));
    averageSeries.setData(
      rows.flatMap((row): LineData<Time>[] =>
        row.average === null ? [] : [{ time: toTime(row), value: row.average }],
      ),
    );
    volumeSeries.setData(
      rows.map(
        (row): HistogramData<Time> => ({
          time: toTime(row),
          value: row.volume,
          color: volumeColor(currentPalette, row.tone),
        }),
      ),
    );

    if (priceLineRef.current) {
      priceSeries.removePriceLine(priceLineRef.current);
      priceLineRef.current = null;
    }
    if (baseline !== undefined) {
      priceLineRef.current = priceSeries.createPriceLine({
        price: baseline,
        color: currentPalette.baseline,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: translateRef.current("symbol.intraday.prevClose"),
      });
    }

    // Keep the user's zoom: only the first payload (or a shorter series, i.e. a
    // new trading day) is fitted; an append/update restores the previous range.
    if (firstPaint || rows.length < previousCount) {
      timeScale.fitContent();
      fittedRef.current = true;
    } else if (previousRange) {
      timeScale.setVisibleLogicalRange(previousRange);
    }
    rowCountRef.current = rows.length;
    visibleRangeRef.current = timeScale.getVisibleLogicalRange();
    const frame = requestAnimationFrame(() => {
      setPriceScaleWidth(chart.priceScale("right").width());
    });
    return () => cancelAnimationFrame(frame);
  }, [rows, baseline, trendTone, light, height]);

  const row = tooltip?.row;
  const delta = row && baseline !== undefined ? row.price - baseline : undefined;
  const avgDelta =
    row && row.average !== null && baseline !== undefined ? row.average - baseline : undefined;

  useEffect(() => {
    const priceSeries = priceRef.current;
    const volumeSeries = volumeRef.current;
    const chart = chartRef.current;
    if (priceSeries === null || volumeSeries === null) return;

    const compute = () => {
      const width = AUCTION_STRIP_WIDTH;
      const openCurve = auction?.open?.curve ?? [];
      const xAt = (index: number): number =>
        4 + (openCurve.length <= 1 ? 0 : (index / (openCurve.length - 1)) * (width - 8));
      const points: Array<{ x: number; y: number }> = [];
      const bars: Array<{ x: number; top: number; height: number }> = [];
      openCurve.forEach((point, index) => {
        const y = priceSeries.priceToCoordinate(point.price);
        if (y !== null) points.push({ x: xAt(index), y: y as number });
        const top = volumeSeries.priceToCoordinate(point.volume);
        if (top !== null) {
          const bounded = Math.max(0, top as number);
          bars.push({ x: xAt(index), top: bounded, height: Math.max(0, height - bounded) });
        }
      });
      const closePrice = auction?.close?.price;
      const closeVolume = auction?.close?.volume;
      const closeY = closePrice === undefined ? null : priceSeries.priceToCoordinate(closePrice);
      const closeTop =
        closeVolume === undefined ? null : volumeSeries.priceToCoordinate(closeVolume);
      setAuctionGeometry({
        open: { points, bars },
        close: {
          point: closeY === null ? null : { x: width / 2, y: closeY },
          bar:
            closeTop === null
              ? null
              : {
                  x: width / 2 - 14,
                  top: Math.max(0, closeTop),
                  height: Math.max(0, height - Math.max(0, closeTop)),
                },
        },
      });
    };

    let frame = requestAnimationFrame(() => {
      compute();
      frame = requestAnimationFrame(compute);
    });
    chart?.timeScale().subscribeVisibleLogicalRangeChange(compute);
    return () => {
      cancelAnimationFrame(frame);
      chart?.timeScale().unsubscribeVisibleLogicalRangeChange(compute);
    };
  }, [auction, height, rows, light]);

  // 筹码峰：与个股日 K 共用同一套接线。
  useChipsOverlay({
    containerRef,
    chartRef,
    seriesRef: priceRef,
    palette,
    chips: { bins: chips, close: chipsClose, asOf: chipsAsOf, band: chipsBand },
  });

  // Auction reference lines: dashed at the captured match price, labelled on the
  // axis. Rebuilt when the capture arrives or the palette changes (chart recreate).
  useEffect(() => {
    const priceSeries = priceRef.current;
    if (priceSeries === null) return;
    const clear = () => {
      for (const line of auctionLinesRef.current) {
        try {
          priceSeries.removePriceLine(line);
        } catch {
          // The chart was disposed first; nothing left to remove.
        }
      }
      auctionLinesRef.current = [];
    };
    clear();
    if (auction === null) return clear;
    const entries = [
      ...(auction.open === undefined
        ? []
        : [
            {
              price: auction.open.price,
              title: t("symbol.intraday.auctionOpen"),
              color: palette?.average,
            },
          ]),
      ...(auction.close === undefined
        ? []
        : [
            {
              price: auction.close.price,
              title: t("symbol.intraday.auctionClose"),
              color: palette?.baseline,
            },
          ]),
    ];
    for (const entry of entries) {
      auctionLinesRef.current.push(
        priceSeries.createPriceLine({
          price: entry.price,
          color: entry.color ?? "#94a3b8",
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: entry.title,
        }),
      );
    }
    return clear;
  }, [auction, palette, t]);

  const auctionChips =
    auction === null
      ? []
      : [
          { key: "open" as const, label: t("symbol.intraday.auctionOpen"), print: auction.open },
          { key: "close" as const, label: t("symbol.intraday.auctionClose"), print: auction.close },
        ].filter((chip) => chip.print !== undefined);

  return (
    <div className="w-full" role="img" aria-label={t("symbol.intraday.title")}>
      {auctionChips.length === 0 || (auctionOpen && auction !== null) ? null : (
        <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[9px] text-faint">
          {auctionChips.map((chip) => (
            <span key={chip.key} className="inline-flex items-center gap-1">
              <span
                className="inline-block h-px w-3.5 border-t border-dashed"
                style={{
                  borderColor: chip.key === "open" ? palette?.average : palette?.baseline,
                }}
              />
              <span>{chip.label}</span>
              <span className="num text-muted">
                {chip.print?.time.slice(0, 5)} · {formatPrice(chip.print?.price ?? 0, currency)} ·{" "}
                {formatVolume(chip.print?.volume ?? 0)}
              </span>
            </span>
          ))}

          <span className="num text-faint">
            {t("symbol.intraday.auctionAsOf", { date: auction?.date ?? "" })}
          </span>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="relative">
          <div
            style={{
              marginLeft: auctionOpen && auction !== null ? AUCTION_STRIP_WIDTH : 0,
              marginRight: auctionOpen && auction !== null ? AUCTION_STRIP_WIDTH : 0,
            }}
          >
            <div ref={containerRef} style={{ height }} className="w-full" />
          </div>
          {auctionOpen && auction !== null ? (
            <AuctionSideStrip
              kind="open"
              geometry={auctionGeometry?.open ?? null}
              auction={auction}
              currency={currency}
              height={height}
              live={auction.live === true}
            />
          ) : null}
          {auctionOpen && auction !== null ? (
            <AuctionSideStrip
              kind="close"
              geometry={auctionGeometry?.close ?? null}
              auction={auction}
              currency={currency}
              height={height}
              live={auction.live === true}
            />
          ) : null}

          <div className="pointer-events-none absolute left-2 top-1 z-10 flex max-w-[calc(100%-3.5rem)] flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[9px] text-faint">
            {baseline !== undefined ? (
              <span className="inline-flex items-center gap-1">
                <span
                  className="inline-block h-px w-3.5 border-t border-dashed"
                  style={{ borderColor: palette?.baseline }}
                />
                <span className="num">
                  {t("symbol.intraday.prevClose")} {formatPrice(baseline, currency)}
                </span>
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-px w-3.5 border-t border-dashed"
                style={{ borderColor: palette?.average }}
              />
              <span>{t("symbol.intraday.average")}</span>
            </span>
          </div>

          {row && tooltip ? (
            <div
              className="pointer-events-none absolute z-20 w-[152px] rounded-md border border-border/80 bg-surface/95 px-2.5 py-2 text-[10px] shadow-xl backdrop-blur"
              style={{
                left: `clamp(0px, ${tooltip.x + 14}px, calc(100% - ${TOOLTIP_WIDTH}px))`,
                top: `clamp(0px, ${tooltip.y + 14}px, calc(100% - 92px))`,
              }}
            >
              <div className="num flex items-center justify-between gap-2 text-foreground">
                <span>{row.clock}</span>
                {delta !== undefined && baseline !== undefined && baseline !== 0 ? (
                  <span className={quoteToneClass(delta)}>{formatPercent(delta / baseline)}</span>
                ) : null}
              </div>
              <dl className="mt-1 space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-faint">{t("symbol.intraday.price")}</dt>
                  <dd
                    className={cn(
                      "num",
                      delta === undefined ? "text-foreground" : quoteToneClass(delta),
                    )}
                  >
                    {formatPrice(row.price, currency)}
                  </dd>
                </div>
                {row.average !== null ? (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-faint">{t("symbol.intraday.average")}</dt>
                    <dd
                      className={cn(
                        "num",
                        avgDelta === undefined ? "text-muted" : quoteToneClass(avgDelta),
                      )}
                    >
                      {formatPrice(row.average, currency)}
                    </dd>
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-faint">{t("symbol.intraday.volume")}</dt>
                  <dd className="num text-muted">{formatVolume(row.volume)}</dd>
                </div>
              </dl>
            </div>
          ) : null}
        </div>

        <div
          className="relative mt-1 h-3.5"
          style={{
            paddingRight: priceScaleWidth,
            marginLeft: auctionOpen && auction !== null ? AUCTION_STRIP_WIDTH : 0,
            marginRight: auctionOpen && auction !== null ? AUCTION_STRIP_WIDTH : 0,
          }}
        >
          <div className="relative h-full">
            {ticks.map((tick, index) => (
              <span
                key={`${tick.label}-${index}`}
                className="absolute top-0 whitespace-nowrap text-[9px] text-faint"
                style={{
                  left: `${tick.position * 100}%`,
                  transform:
                    index === 0
                      ? "none"
                      : index === ticks.length - 1
                        ? "translateX(-100%)"
                        : "translateX(-50%)",
                }}
              >
                {tick.label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
