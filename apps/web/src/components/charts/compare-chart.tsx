"use client";

import {
  ColorType,
  createChart,
  type IChartApi,
  type ISeriesApi,
  LineSeries,
  LineStyle,
  type Time,
} from "lightweight-charts";
import { useEffect, useRef } from "react";
import { readChartPalette } from "@/components/symbol/chart-palette";
import type { CompareSeries } from "@/components/symbol/compare-model";
import { useTheme } from "@/lib/theme";

interface CompareChartProps {
  series: CompareSeries[];
  height?: number;
}

/** Axis label of one normalised point: percentages, not prices. */
function percentFormat(value: number): string {
  return `${value.toFixed(2)}%`;
}

/**
 * Multi-symbol overlay chart.
 *
 * Every series is already normalised to cumulative % change by
 * `compare-model.ts`, so the chart's **right axis is a percentage axis** — it is
 * derived from these series alone and never from the candlestick chart's price
 * axis. Colours come from the token palette (`chart-palette.series`), assigned by
 * the caller's legend order.
 */
export function CompareChart({ series, height = 360 }: CompareChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const lineRefs = useRef<ISeriesApi<"Line">[]>([]);
  const { resolvedTheme } = useTheme();
  const light = resolvedTheme === "light";

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const palette = readChartPalette(container);
    const chart = createChart(container, {
      width: container.clientWidth,
      height,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: palette.text,
        fontSize: 11,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: palette.grid },
        horzLines: { color: palette.grid },
      },
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: { top: 0.08, bottom: 0.08 },
        // The axis belongs to the normalised series only.
        mode: 0,
      },
      timeScale: { borderVisible: false, rightOffset: 3 },
      crosshair: { mode: 0 },
    });
    chartRef.current = chart;
    lineRefs.current = [];

    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      lineRefs.current = [];
    };
    // Recreated per theme so the token palette is re-read; data is applied below.
  }, [height, light]);

  useEffect(() => {
    const chart = chartRef.current;
    const container = containerRef.current;
    if (!chart || !container || series.length === 0) return;
    const palette = readChartPalette(container);

    for (const existing of lineRefs.current) chart.removeSeries(existing);
    lineRefs.current = [];

    series.forEach((entry, index) => {
      const line = chart.addSeries(LineSeries, {
        color: palette.series[index % palette.series.length] ?? palette.text,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 3,
        priceFormat: {
          type: "custom",
          formatter: percentFormat,
          minMove: 0.01,
        },
      });
      line.setData(entry.points.map((point) => ({ time: point.time as Time, value: point.value })));
      lineRefs.current.push(line);
    });

    // The 0% line is the normalisation base: above it is a gain, below a loss.
    const first = lineRefs.current[0];
    if (first) {
      first.createPriceLine({
        price: 0,
        color: palette.baseline,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: "",
      });
    }
    chart.timeScale().fitContent();
  }, [series, light]);

  return <div ref={containerRef} style={{ height }} className="w-full" />;
}
