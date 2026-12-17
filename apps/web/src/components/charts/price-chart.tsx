"use client";

import type { Candle, IndicatorPoint, IndicatorSeries, Interval } from "@epoch/core";
import { formatPrice } from "@epoch/core";
import { cn } from "@epoch/ui";
import {
  type CandlestickData,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  createChart,
  type HistogramData,
  HistogramSeries,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  LineSeries,
  LineStyle,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ChartPalette, readChartPalette } from "@/components/symbol/chart-palette";
import {
  type Drawing,
  type DrawingAnchor,
  type DrawingKind,
  fibonacciLadder,
  finalizeDrawing,
  needsTwoPoints,
} from "@/components/symbol/drawing-model";
import { useTheme } from "@/lib/theme";
import { disposeChart } from "./dispose-chart";

export interface OverlayToggles {
  sma20: boolean;
  sma50: boolean;
  sma200: boolean;
  volume?: boolean;
}

interface PriceChartProps {
  candles: Candle[];
  /** SMA series; computed client-side from `candles` (no /indicators round trip). */
  indicatorOverlays?: IndicatorSeries["overlays"];
  interval: Interval;
  currency: string;
  overlays: OverlayToggles;
  height?: number;
  /** Persisted drawings for this symbol (daily K only). */
  drawings?: Drawing[];
  /** Drawing tool currently armed, or `null` when the chart is in pan mode. */
  tool?: DrawingKind | null;
  /** Emitted when a drawing gesture completes. */
  onDrawingComplete?: (drawing: Drawing) => void;
  /**
   * Estimated chip distribution **as of one trading day**, drawn as a horizontal
   * ladder in the right gutter so every bar shares the price axis with the candles.
   * `null`/empty hides the gutter; the caller owns the estimate and its date.
   */
  chips?: readonly { price: number; weight: number }[] | null;
  /** Trading day the ladder belongs to (`YYYY-MM-DD`), printed on the gutter. */
  chipsAsOf?: string | null;
  /** Price the ladder colours are relative to (that day's close). */
  chipsClose?: number | null;
  /** Highlighted cost band (90% or 70% of the chips). */
  chipsBand?: { low: number; high: number } | null;
  /**
   * Clicking inside the plot area emits the trading day under the pointer, so the
   * caller can move the chip ladder to that day. Drawing tools keep priority.
   */
  onCandleClick?: (date: string) => void;
}

const OVERLAY_KEYS = ["sma20", "sma50", "sma200"] as const;

function toTime(iso: string, intraday: boolean): Time {
  if (intraday) {
    return Math.floor(new Date(iso).getTime() / 1_000) as UTCTimestamp;
  }
  return iso.slice(0, 10);
}

function toLine(points: IndicatorPoint[] | undefined, intraday: boolean): LineData<Time>[] {
  if (!points) return [];
  return points.map((point) => ({ time: toTime(point.time, intraday), value: point.value }));
}

/** Chart `Time` → the stable key stored in a drawing anchor. */
function timeKey(time: Time): string {
  if (typeof time === "object")
    return `${time.year}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`;
  return typeof time === "string"
    ? time.slice(0, 10)
    : new Date(Number(time) * 1_000).toISOString().slice(0, 10);
}

/** Price/time anchor of one click, or `null` outside the plot area. */
function anchorAt(
  chart: IChartApi,
  series: ISeriesApi<"Candlestick">,
  x: number,
  y: number,
): DrawingAnchor | null {
  const time = chart.timeScale().coordinateToTime(x);
  const price = series.coordinateToPrice(y);
  if (time === null || price === null || !Number.isFinite(price) || price <= 0) return null;
  return { time: timeKey(time), price };
}

/**
 * Daily candlestick chart with optional drawing tools.
 *
 * Colours come from the design tokens through `chart-palette.ts`, so this
 * component never hard-codes a hex value. The drawings are an **SVG overlay** on
 * top of the canvas: the chart supplies the two coordinate conversions
 * (`coordinateToTime` / `coordinateToPrice`), the overlay reuses them to paint
 * every line on each visible-range change, and the drawing data itself lives in
 * `drawing-model.ts` (validated, capped, persisted per symbol).
 *
 * The right price axis is driven by the candlestick series alone; the overlay
 * never adds a series, so the axis cannot be stretched by a drawing.
 */
export function PriceChart({
  candles,
  indicatorOverlays: overlaySeries,
  interval,
  currency,
  overlays,
  height = 420,
  drawings = [],
  tool = null,
  onDrawingComplete,
  chips = null,
  chipsAsOf = null,
  chipsClose = null,
  chipsBand = null,
  onCandleClick,
}: PriceChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const currencyRef = useRef(currency);
  currencyRef.current = currency;
  const candlesRef = useRef(candles);
  candlesRef.current = candles;
  const intervalRef = useRef(interval);
  intervalRef.current = interval;

  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const overlayRefs = useRef<Partial<Record<keyof OverlayToggles, ISeriesApi<"Line">>>>({});
  const { resolvedTheme } = useTheme();
  const light = resolvedTheme === "light";

  const [palette, setPalette] = useState<ChartPalette | null>(null);
  /** Bumped on pan/zoom/resize so the SVG overlay re-projects its anchors. */
  const [, setRevision] = useState(0);
  const [paneWidth, setPaneWidth] = useState(0);
  const [paneHeight, setPaneHeight] = useState(height);
  const [draft, setDraft] = useState<DrawingAnchor | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);

  const bump = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const nextPalette = readChartPalette(container);
    setPalette(nextPalette);

    const chart = createChart(container, {
      width: container.clientWidth,
      height,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: nextPalette.text,
        fontSize: 11,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: nextPalette.grid },
        horzLines: { color: nextPalette.grid },
      },
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: { top: 0.08, bottom: 0.26 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: interval === "1h",
        secondsVisible: false,
        rightOffset: 3,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: nextPalette.crosshair,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: nextPalette.baseline,
        },
        horzLine: {
          color: nextPalette.crosshair,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: nextPalette.baseline,
        },
      },
      handleScale: { axisPressedMouseMove: true },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: nextPalette.up,
      downColor: nextPalette.down,
      borderVisible: false,
      wickUpColor: nextPalette.up,
      wickDownColor: nextPalette.down,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false,
    });
    chart.priceScale("volume").applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });

    const lineOptions = {
      lineWidth: 1 as const,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    };
    const sma20 = chart.addSeries(LineSeries, { ...lineOptions, color: nextPalette.series[0] });
    const sma50 = chart.addSeries(LineSeries, { ...lineOptions, color: nextPalette.series[3] });
    const sma200 = chart.addSeries(LineSeries, { ...lineOptions, color: nextPalette.series[1] });

    chartRef.current = chart;
    candleRef.current = candleSeries;
    volumeRef.current = volumeSeries;
    overlayRefs.current = { sma20, sma50, sma200 };

    const setLegend = (candle?: CandlestickData<Time>) => {
      if (!legendRef.current) return;
      if (!candle) {
        legendRef.current.textContent = "";
        return;
      }
      const price = (value: number) => formatPrice(value, currencyRef.current);
      legendRef.current.textContent = `${timeKey(candle.time)}  O ${price(candle.open)}   H ${price(candle.high)}   L ${price(
        candle.low,
      )}   C ${price(candle.close)}`;
    };

    chart.subscribeCrosshairMove((param) => {
      const current = candlesRef.current;
      const intraday = intervalRef.current === "1h";
      if (!param.time || !param.point) {
        const last = current.at(-1);
        setLegend(last ? toCandleData(last, intraday) : undefined);
        return;
      }
      const data = param.seriesData.get(candleSeries) as CandlestickData<Time> | undefined;
      setLegend(data);
    });

    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setPaneWidth(Math.max(0, container.clientWidth - chart.priceScale("right").width()));
        setPaneHeight(Math.max(0, height - chart.timeScale().height()));
        bump();
      });
    };

    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth });
      measure();
    });
    observer.observe(container);

    // Re-project the drawings (and the chip gutter) whenever the visible window
    // moves. The extra frame matters: lightweight-charts applies the new price
    // scale *after* this callback, so a single render would project with the old
    // scale and the gutter visibly lagged the candles while zooming.
    const onRange = () => {
      bump();
      requestAnimationFrame(bump);
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    measure();

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
      disposeChart(chart);
      chartRef.current = null;
      candleRef.current = null;
      volumeRef.current = null;
      overlayRefs.current = {};
    };
    // The chart is created once per theme; data and options are applied by the effects below.
  }, [height, light, interval, bump]);

  // A drawing tool takes over the mouse: panning/zooming is disabled while armed.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.applyOptions({ handleScroll: tool === null, handleScale: tool === null });
    setDraft(null);
  }, [tool]);

  useEffect(() => {
    const candleSeries = candleRef.current;
    const volumeSeries = volumeRef.current;
    if (!candleSeries || !volumeSeries || !palette) return;

    const intraday = interval === "1h";
    candleSeries.setData(candles.map((candle) => toCandleData(candle, intraday)));
    volumeSeries.setData(
      candles.map(
        (candle): HistogramData<Time> => ({
          time: toTime(candle.time, intraday),
          value: candle.volume,
          color: candle.close >= candle.open ? palette.volumeUp : palette.volumeDown,
        }),
      ),
    );
    const axis = chartRef.current?.timeScale();
    if (axis && candles.length > 0) {
      const count = Math.max(30, Math.min(140, Math.floor(axis.width() / 7)));
      axis.setVisibleLogicalRange({
        from: Math.max(-0.5, candles.length - count - 0.5),
        to: candles.length + 2,
      });
    }
    if (legendRef.current && candles.length > 0) {
      const last = toCandleData(candles[candles.length - 1] as Candle, intraday);
      const price = (value: number) => formatPrice(value, currency);
      legendRef.current.textContent = `${timeKey(last.time)}  O ${price(last.open)}   H ${price(last.high)}   L ${price(
        last.low,
      )}   C ${price(last.close)}`;
    }
    bump();
  }, [candles, interval, currency, palette, light, bump]);

  useEffect(() => {
    const intraday = interval === "1h";
    const series = overlayRefs.current;
    series.sma20?.setData(toLine(overlaySeries?.sma20, intraday));
    series.sma50?.setData(toLine(overlaySeries?.sma50, intraday));
    series.sma200?.setData(toLine(overlaySeries?.sma200, intraday));
  }, [overlaySeries, interval, light, height]);

  useEffect(() => {
    const series = overlayRefs.current;
    for (const key of OVERLAY_KEYS) {
      series[key]?.applyOptions({ visible: overlays[key] });
    }
    volumeRef.current?.applyOptions({ visible: overlays.volume !== false });
    chartRef.current?.priceScale("right").applyOptions({
      scaleMargins: { top: 0.1, bottom: overlays.volume === false ? 0.06 : 0.26 },
    });
  }, [overlays, light, interval, height, palette]);

  const chart = chartRef.current;
  const series = candleRef.current;

  const xOf = useCallback(
    (time: string): number | null => {
      if (!chart) return null;
      const coordinate = chart.timeScale().timeToCoordinate(time as Time);
      return coordinate === null ? null : coordinate;
    },
    [chart],
  );
  const yOf = useCallback(
    (price: number): number | null => {
      if (!series) return null;
      const coordinate = series.priceToCoordinate(price);
      return coordinate === null ? null : coordinate;
    },
    [series],
  );

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!chart || !series) return;
    const container = containerRef.current;
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    if (x < 0 || y < 0 || x > paneWidth || y > paneHeight) return;
    // No drawing tool armed → the click selects the trading day under the pointer
    // (the chip ladder follows it). With a tool armed, drawing keeps priority.
    if (!tool) {
      const anchor = anchorAt(chart, series, x, y);
      if (anchor) onCandleClick?.(anchor.time);
      return;
    }
    const anchor = anchorAt(chart, series, x, y);
    if (!anchor) return;
    if (!needsTwoPoints(tool)) {
      const drawing = finalizeDrawing(tool, anchor);
      if (drawing) onDrawingComplete?.(drawing);
      return;
    }
    if (!draft) {
      setDraft(anchor);
      setHover({ x, y });
      return;
    }
    const drawing = finalizeDrawing(tool, draft, anchor);
    if (drawing) onDrawingComplete?.(drawing);
    setDraft(null);
    setHover(null);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!tool) return;
    const container = containerRef.current;
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    setHover({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
  };

  const overlay = renderDrawings({
    drawings,
    draft,
    hover,
    tool,
    palette,
    paneWidth,
    paneHeight,
    xOf,
    yOf,
  });

  const peak = chips?.reduce((max, bin) => Math.max(max, bin.weight), 0) ?? 0;
  return (
    <div className="flex min-w-0" data-price-chart={interval}>
      <div
        className={cn(
          "relative min-w-0 flex-1 overflow-hidden",
          tool !== null && "cursor-crosshair",
        )}
      >
        <div
          ref={legendRef}
          className="pointer-events-none absolute left-1 top-0 z-10 max-w-full bg-background/80 font-mono text-[10px] text-muted"
        />
        <div
          ref={containerRef}
          style={{ height }}
          className="w-full"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHover(null)}
        />
        <svg
          className="pointer-events-none absolute left-0 top-0 z-10 overflow-visible"
          width={paneWidth}
          height={paneHeight}
          aria-hidden
        >
          {overlay}
        </svg>
      </div>
      {chips && peak > 0 && series && (
        <svg
          data-chip-ladder="true"
          className="w-[18%] max-w-40 shrink-0 overflow-hidden border-l border-border/60"
          height={paneHeight}
          role="img"
          aria-label={chipsAsOf ?? "Chips"}
        >
          <title>{chipsAsOf}</title>
          {chips.map((bin, i) => {
            const y = yOf(bin.price);
            if (y === null || !Number.isFinite(y) || bin.weight <= 0) return null;
            const next = yOf(chips[i + 1]?.price ?? chips[i - 1]?.price ?? bin.price);
            const h = Math.max(1, Math.abs(y - (next ?? y)) - 0.5);
            const inside =
              !chipsBand || (bin.price >= chipsBand.low && bin.price <= chipsBand.high);
            return (
              <rect
                key={bin.price}
                x="0"
                y={y - h / 2}
                height={h}
                width={`${(96 * bin.weight) / peak}%`}
                fill={bin.price <= (chipsClose ?? 0) ? palette?.up : palette?.down}
                opacity={inside ? 0.82 : 0.32}
              >
                <title>{`${formatPrice(bin.price, currency)} · ${(100 * bin.weight).toFixed(2)}%`}</title>
              </rect>
            );
          })}
        </svg>
      )}
    </div>
  );
}

interface RenderInput {
  drawings: Drawing[];
  draft: DrawingAnchor | null;
  hover: { x: number; y: number } | null;
  tool: DrawingKind | null;
  palette: ChartPalette | null;
  paneWidth: number;
  paneHeight: number;
  xOf: (time: string) => number | null;
  yOf: (price: number) => number | null;
}

/** Paints every drawing in the current projection; unprojectable ones are skipped. */
function renderDrawings(input: RenderInput): ReactNode[] {
  const { drawings, draft, hover, tool, palette, paneWidth, paneHeight, xOf, yOf } = input;
  const ink = palette?.drawing ?? "currentColor";
  const nodes: ReactNode[] = [];

  const previewStart = draft && hover ? { x: xOf(draft.time), y: yOf(draft.price) } : null;

  for (const drawing of drawings) {
    const id = drawing.id;
    if (drawing.kind === "horizontal") {
      const y = yOf(drawing.price);
      if (y === null) continue;
      nodes.push(
        <line
          key={id}
          x1={0}
          x2={paneWidth}
          y1={y}
          y2={y}
          stroke={ink}
          strokeWidth={1}
          strokeDasharray="4 3"
        />,
        <text
          key={`${id}-label`}
          x={paneWidth - 4}
          y={y - 3}
          textAnchor="end"
          fontSize={9}
          fill={ink}
        >
          {drawing.price.toFixed(2)}
        </text>,
      );
      continue;
    }
    if (drawing.kind === "vertical") {
      const x = xOf(drawing.time);
      if (x === null) continue;
      nodes.push(
        <line
          key={id}
          x1={x}
          x2={x}
          y1={0}
          y2={paneHeight}
          stroke={ink}
          strokeWidth={1}
          strokeDasharray="4 3"
        />,
      );
      continue;
    }
    const x1 = xOf(drawing.from.time);
    const y1 = yOf(drawing.from.price);
    const x2 = xOf(drawing.to.time);
    const y2 = yOf(drawing.to.price);
    if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
    if (drawing.kind === "trend") {
      nodes.push(
        <g key={id}>
          <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={ink} strokeWidth={1.4} />
          <circle cx={x1} cy={y1} r={2.5} fill={ink} />
          <circle cx={x2} cy={y2} r={2.5} fill={ink} />
        </g>,
      );
      continue;
    }
    if (drawing.kind === "rect") {
      nodes.push(
        <rect
          key={id}
          x={Math.min(x1, x2)}
          y={Math.min(y1, y2)}
          width={Math.abs(x2 - x1)}
          height={Math.abs(y2 - y1)}
          fill={palette?.drawingFill ?? "transparent"}
          stroke={ink}
          strokeWidth={1.2}
        />,
      );
      continue;
    }
    // Fibonacci retracement: horizontal levels between the two x anchors.
    const left = Math.min(x1, x2);
    const width = Math.abs(x2 - x1);
    for (const level of fibonacciLadder(drawing.from.price, drawing.to.price)) {
      const y = yOf(level.price);
      if (y === null) continue;
      nodes.push(
        <g key={`${id}-${level.ratio}`}>
          <line
            x1={left}
            x2={left + width}
            y1={y}
            y2={y}
            stroke={ink}
            strokeWidth={level.ratio === 0 || level.ratio === 1 ? 1.4 : 1}
            strokeOpacity={level.ratio === 0 || level.ratio === 1 ? 1 : 0.65}
          />
          <text
            x={left + width - 2}
            y={y - 2}
            textAnchor="end"
            fontSize={8}
            fill={ink}
            fillOpacity={0.8}
          >
            {level.label}
          </text>
        </g>,
      );
    }
  }

  if (draft && previewStart && hover) {
    const endX = hover.x;
    const endY = hover.y;
    if (tool === "horizontal") {
      nodes.push(
        <line
          key="preview"
          x1={0}
          x2={paneWidth}
          y1={endY}
          y2={endY}
          stroke={ink}
          strokeDasharray="3 3"
        />,
      );
    } else if (tool === "vertical") {
      nodes.push(
        <line
          key="preview"
          x1={endX}
          x2={endX}
          y1={0}
          y2={paneHeight}
          stroke={ink}
          strokeDasharray="3 3"
        />,
      );
    } else if (previewStart.x !== null && previewStart.y !== null) {
      nodes.push(
        <line
          key="preview"
          x1={previewStart.x}
          y1={previewStart.y}
          x2={endX}
          y2={endY}
          stroke={ink}
          strokeDasharray="3 3"
        />,
      );
    }
  }

  return nodes;
}

/** Candle → the lightweight-charts candlestick payload for the current interval. */
function toCandleData(candle: Candle, intraday: boolean): CandlestickData<Time> {
  return {
    time: toTime(candle.time, intraday),
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
  };
}
