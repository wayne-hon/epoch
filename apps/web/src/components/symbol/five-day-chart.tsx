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
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { MinuteBar } from "@/lib/queries";
import { useTheme } from "@/lib/theme";
import { type ChartPalette, chartOptions, readChartPalette, volumeColor } from "./chart-palette";
import {
  aggregateFiveDays,
  buildFiveDayRows,
  type FiveDayRow,
  fiveDayAxisTicks,
} from "./five-day-model";
import { intradayTone } from "./intraday-model";
import { hasNumber, quoteToneClass } from "./tone";

interface FiveDayChartProps {
  bars: MinuteBar[];
  /** Close of the session before the window; the 0% reference line. */
  baseline?: number;
  currency: string;
  height: number;
}

interface ChartTooltip {
  x: number;
  y: number;
  row: FiveDayRow;
}

const TOOLTIP_WIDTH = 164;

function toTime(row: FiveDayRow): UTCTimestamp {
  return row.time as UTCTimestamp;
}

/**
 * Five-day intraday chart (5 日): the 5-minute close line, the cumulative VWAP,
 * yesterday's-close baseline and a volume histogram.
 *
 * The bars ride an ordinal axis (see `five-day-model.ts`), so lunch breaks,
 * weekends and the overnight window never become horizontal gaps and five
 * sessions fit a 390 px screen. Below the canvas, one compact chip per session
 * carries that day's change (aggregated from the same bars, no second request),
 * and the axis labels dates plus the closing clock.
 *
 * Colours come from the token palette only: A-share red for rising, green for
 * falling, applied through `quoteToneClass` / the chart palette.
 */
export function FiveDayChart({ bars, baseline, currency, height }: FiveDayChartProps) {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const light = resolvedTheme === "light";

  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const priceRef = useRef<ISeriesApi<"Line"> | null>(null);
  const averageRef = useRef<ISeriesApi<"Line"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const priceLineRef = useRef<IPriceLine | null>(null);
  const paletteRef = useRef<ChartPalette | null>(null);
  const rowsRef = useRef<Map<number, FiveDayRow>>(new Map());
  const translateRef = useRef(t);
  translateRef.current = t;

  const base = hasNumber(baseline) && baseline > 0 ? baseline : undefined;

  const [palette, setPalette] = useState<ChartPalette | null>(null);
  const [priceScaleWidth, setPriceScaleWidth] = useState(0);
  const [tooltip, setTooltip] = useState<ChartTooltip | null>(null);

  const rows = useMemo(() => buildFiveDayRows(bars, base), [bars, base]);
  const ticks = useMemo(() => fiveDayAxisTicks(rows), [rows]);
  const days = useMemo(() => aggregateFiveDays(rows, base), [rows, base]);

  const lastPrice = rows.at(-1)?.price;
  const trendTone =
    hasNumber(lastPrice) && base !== undefined ? intradayTone(lastPrice, base) : "flat";

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const nextPalette = readChartPalette(container);
    paletteRef.current = nextPalette;
    setPalette(nextPalette);

    const chart = createChart(container, {
      ...chartOptions(nextPalette, { height, interactive: true, verticalGrid: true }),
      width: container.clientWidth,
    });

    const priceSeries = chart.addSeries(LineSeries, {
      color: nextPalette.up,
      lineWidth: 2,
      priceLineVisible: false,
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
    chart.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    chartRef.current = chart;
    priceRef.current = priceSeries;
    averageRef.current = averageSeries;
    volumeRef.current = volumeSeries;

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
    if (!chart || !priceSeries || !averageSeries || !volumeSeries || !currentPalette) return;

    rowsRef.current = new Map(rows.map((row) => [row.time, row]));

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
    if (base !== undefined) {
      priceLineRef.current = priceSeries.createPriceLine({
        price: base,
        color: currentPalette.baseline,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: translateRef.current("symbol.fiveDay.baseline"),
      });
    }

    chart.timeScale().fitContent();
    const frame = requestAnimationFrame(() => {
      setPriceScaleWidth(chart.priceScale("right").width());
    });
    return () => cancelAnimationFrame(frame);
  }, [rows, base, trendTone, light, height]);

  const row = tooltip?.row;
  const changePct = row && base !== undefined && base > 0 ? row.price / base - 1 : undefined;
  const avgChangePct =
    row && row.average !== null && base !== undefined && base > 0
      ? row.average / base - 1
      : undefined;

  return (
    <div className="w-full" role="img" aria-label={t("symbol.fiveDay.title")}>
      <div className="relative">
        <div ref={containerRef} style={{ height }} className="w-full" />

        <div className="pointer-events-none absolute left-2 top-1 z-10 flex max-w-[calc(100%-3.5rem)] flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[9px] text-faint">
          {base !== undefined ? (
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-px w-3.5 border-t border-dashed"
                style={{ borderColor: palette?.baseline }}
              />
              <span className="num">
                {t("symbol.fiveDay.baseline")} {formatPrice(base, currency)}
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
            className="pointer-events-none absolute z-20 w-[164px] rounded-md border border-border/80 bg-surface/95 px-2.5 py-2 text-[10px] shadow-xl backdrop-blur"
            style={{
              left: `clamp(0px, ${tooltip.x + 14}px, calc(100% - ${TOOLTIP_WIDTH}px))`,
              top: `clamp(0px, ${tooltip.y + 14}px, calc(100% - 104px))`,
            }}
          >
            <div className="num flex items-center justify-between gap-2 text-foreground">
              <span>{row.label}</span>
              {changePct !== undefined ? (
                <span className={quoteToneClass(changePct)}>{formatPercent(changePct)}</span>
              ) : null}
            </div>
            <dl className="mt-1 space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-faint">{t("symbol.intraday.price")}</dt>
                <dd
                  className={cn(
                    "num",
                    changePct === undefined ? "text-foreground" : quoteToneClass(changePct),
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
                      avgChangePct === undefined ? "text-muted" : quoteToneClass(avgChangePct),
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

      {days.length > 1 ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {days.map((day) => (
            <span
              key={day.date}
              className="inline-flex items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-[9px]"
            >
              <span className="text-faint">{day.date.slice(5)}</span>
              <span
                className={cn(
                  "num",
                  day.changePct === null ? "text-muted" : quoteToneClass(day.changePct),
                )}
              >
                {day.changePct === null ? t("symbol.stats.none") : formatPercent(day.changePct)}
              </span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
