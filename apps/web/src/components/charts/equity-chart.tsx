"use client";

import type { BacktestResult } from "@epoch/core";
import { formatCompact } from "@epoch/core";
import {
  type AreaData,
  AreaSeries,
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type LineData,
  LineSeries,
  LineStyle,
  type Time,
} from "lightweight-charts";
import { useEffect, useRef } from "react";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";

function toTime(iso: string): Time {
  return iso.slice(0, 10);
}

export function EquityChart({ result }: { result: BacktestResult }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const { resolvedTheme } = useTheme();
  const { t } = useI18n();
  const light = resolvedTheme === "light";

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      width: container.clientWidth,
      height: 280,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: light ? "#64748b" : "#7d8695",
        fontSize: 11,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: light ? "rgba(15,23,42,0.07)" : "rgba(255,255,255,0.035)" },
        horzLines: { color: light ? "rgba(15,23,42,0.07)" : "rgba(255,255,255,0.035)" },
      },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.08 } },
      timeScale: { borderVisible: false, rightOffset: 2 },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: light ? "rgba(15,23,42,0.2)" : "rgba(255,255,255,0.18)",
          style: LineStyle.Dashed,
          labelBackgroundColor: light ? "#e2e8f0" : "#1f2733",
        },
        horzLine: {
          color: light ? "rgba(15,23,42,0.2)" : "rgba(255,255,255,0.18)",
          style: LineStyle.Dashed,
          labelBackgroundColor: light ? "#e2e8f0" : "#1f2733",
        },
      },
    });

    const accent = light ? "#4d7c0f" : "#c8f751";
    const accentArea = light ? "rgba(77,124,15,0.18)" : "rgba(200,247,81,0.20)";
    const strategy = chart.addSeries(AreaSeries, {
      lineColor: accent,
      topColor: accentArea,
      bottomColor: light ? "rgba(77,124,15,0.01)" : "rgba(200,247,81,0.01)",
      lineWidth: 2,
      priceLineVisible: false,
    });
    const benchmark = chart.addSeries(LineSeries, {
      color: light ? "rgba(100,116,139,0.8)" : "rgba(148,163,184,0.75)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    strategy.setData(
      result.equityCurve.map(
        (point): AreaData<Time> => ({ time: toTime(point.time), value: point.equity }),
      ),
    );
    benchmark.setData(
      result.equityCurve.map(
        (point): LineData<Time> => ({ time: toTime(point.time), value: point.benchmark }),
      ),
    );
    chart.timeScale().fitContent();

    const observer = new ResizeObserver(() => chart.applyOptions({ width: container.clientWidth }));
    observer.observe(container);
    chartRef.current = chart;

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
    };
  }, [result, light]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-4 text-[10px] text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-0.5 w-3 bg-accent" /> {t("research.results.strategy")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-0.5 w-3 border-t border-dashed border-muted" />{" "}
          {t("research.results.buyHold")}
        </span>
        <span className="ml-auto">
          {t("research.results.finalEquity")}{" "}
          {formatCompact(result.equityCurve.at(-1)?.equity ?? 0, result.currency)}
        </span>
      </div>
      <div ref={containerRef} className="h-[280px] w-full" />
    </div>
  );
}
