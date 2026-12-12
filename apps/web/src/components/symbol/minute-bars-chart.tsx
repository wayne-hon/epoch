"use client";

import { formatPrice, formatVolume } from "@epoch/core";
import { cn } from "@epoch/ui";
import {
  type CandlestickData,
  CandlestickSeries,
  createChart,
  type HistogramData,
  HistogramSeries,
  type IChartApi,
  type ISeriesApi,
  type LogicalRange,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { MinuteBar, MinuteBarInterval } from "@/lib/queries";
import { useTheme } from "@/lib/theme";
import { type ChartPalette, chartOptions, readChartPalette, volumeColor } from "./chart-palette";
import { buildMinuteRows, type MinuteRow, minuteAxisTicks } from "./intraday-model";

interface MinuteBarsChartProps {
  bars: MinuteBar[];
  interval: MinuteBarInterval;
  currency: string;
  height: number;
}

interface ChartTooltip {
  x: number;
  y: number;
  row: MinuteRow;
}

const TOOLTIP_WIDTH = 168;

function toTime(row: MinuteRow): UTCTimestamp {
  return row.time as UTCTimestamp;
}

/**
 * Multi-day minute-bar chart (5 / 15 / 30 / 60 minutes).
 *
 * Bars are placed on an ordinal axis (see `intraday-model.ts`): the source
 * timestamps are ISO, but weekends and overnight windows are collapsed so a
 * five-day window stays readable at 390 px. Axis labels become dates once more
 * than one trading day is in view.
 *
 * A-share colour convention (red up / green down) is applied through the same
 * token palette as the intraday chart.
 */
export function MinuteBarsChart({ bars, interval, currency, height }: MinuteBarsChartProps) {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const light = resolvedTheme === "light";

  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const paletteRef = useRef<ChartPalette | null>(null);
  const rowsRef = useRef<Map<number, MinuteRow>>(new Map());
  const translateRef = useRef(t);
  translateRef.current = t;
  /**
   * A 30 s refresh updates the newest bar in place; the previous logical range
   * is restored so the user's zoom and the crosshair stay where they were. The
   * range is only re-fitted on first paint or when the series shrinks.
   */
  const fittedRef = useRef(false);
  const rowCountRef = useRef(0);
  const visibleRangeRef = useRef<LogicalRange | null>(null);

  const [priceScaleWidth, setPriceScaleWidth] = useState(0);
  const [tooltip, setTooltip] = useState<ChartTooltip | null>(null);

  const rows = useMemo(() => buildMinuteRows(bars, interval), [bars, interval]);
  const ticks = useMemo(() => minuteAxisTicks(rows), [rows]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const palette = readChartPalette(container);
    paletteRef.current = palette;

    const chart = createChart(container, {
      ...chartOptions(palette, { height, interactive: true, verticalGrid: true }),
      width: container.clientWidth,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: palette.up,
      downColor: palette.down,
      borderVisible: false,
      wickUpColor: palette.up,
      wickDownColor: palette.down,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: { type: "volume" },
      priceLineVisible: false,
      lastValueVisible: false,
    });
    chart.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    chartRef.current = chart;
    candleRef.current = candleSeries;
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
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
      volumeRef.current = null;
    };
  }, [height, light]);

  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleRef.current;
    const volumeSeries = volumeRef.current;
    const palette = paletteRef.current;
    if (!chart || !candleSeries || !volumeSeries || !palette) return;

    rowsRef.current = new Map(rows.map((row) => [row.time, row]));

    const timeScale = chart.timeScale();
    const previousRange = visibleRangeRef.current;
    const previousCount = rowCountRef.current;
    const firstPaint = !fittedRef.current || previousCount === 0;

    candleSeries.applyOptions({
      upColor: palette.up,
      downColor: palette.down,
      wickUpColor: palette.up,
      wickDownColor: palette.down,
    });
    candleSeries.setData(
      rows.map(
        (row): CandlestickData<Time> => ({
          time: toTime(row),
          open: row.open,
          high: row.high,
          low: row.low,
          close: row.close,
        }),
      ),
    );
    volumeSeries.setData(
      rows.map(
        (row): HistogramData<Time> => ({
          time: toTime(row),
          value: row.volume,
          color: volumeColor(palette, row.tone),
        }),
      ),
    );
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
  }, [rows, light, height]);

  const row = tooltip?.row;

  return (
    <div className="w-full" role="img" aria-label={t("symbol.minute.title")}>
      <div className="relative">
        <div ref={containerRef} style={{ height }} className="w-full" />

        {row && tooltip ? (
          <div
            className="pointer-events-none absolute z-20 w-[168px] rounded-md border border-border/80 bg-surface/95 px-2.5 py-2 text-[10px] shadow-xl backdrop-blur"
            style={{
              left: `clamp(0px, ${tooltip.x + 14}px, calc(100% - ${TOOLTIP_WIDTH}px))`,
              top: `clamp(0px, ${tooltip.y + 14}px, calc(100% - 104px))`,
            }}
          >
            <div className="num text-[10px] text-foreground">{row.label}</div>
            <dl className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5">
              <div className="flex items-center justify-between gap-1">
                <dt className="text-faint">{t("symbol.stats.open")}</dt>
                <dd className="num text-muted">{formatPrice(row.open, currency)}</dd>
              </div>
              <div className="flex items-center justify-between gap-1">
                <dt className="text-faint">{t("symbol.stats.high")}</dt>
                <dd className="num text-muted">{formatPrice(row.high, currency)}</dd>
              </div>
              <div className="flex items-center justify-between gap-1">
                <dt className="text-faint">{t("symbol.stats.low")}</dt>
                <dd className="num text-muted">{formatPrice(row.low, currency)}</dd>
              </div>
              <div className="flex items-center justify-between gap-1">
                <dt className="text-faint">{t("symbol.intraday.close")}</dt>
                <dd
                  className={cn(
                    "num",
                    row.tone === "up"
                      ? "text-down"
                      : row.tone === "down"
                        ? "text-up"
                        : "text-muted",
                  )}
                >
                  {formatPrice(row.close, currency)}
                </dd>
              </div>
            </dl>
            <div className="mt-1 flex items-center justify-between gap-2 border-t border-border/60 pt-1">
              <span className="text-faint">{t("symbol.intraday.volume")}</span>
              <span className="num text-muted">{formatVolume(row.volume)}</span>
            </div>
          </div>
        ) : null}
      </div>

      <div className="relative mt-1 h-3.5" style={{ paddingRight: priceScaleWidth }}>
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
  );
}
