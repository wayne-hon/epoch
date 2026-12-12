import type { IChartApi, ISeriesApi, SeriesType, Time } from "lightweight-charts";
import { type RefObject, useEffect, useRef } from "react";
import type { ChartPalette } from "@/components/symbol/chart-palette";
import {
  ChipsPrimitive,
  type ChipsPrimitiveBin,
  type ChipsPrimitiveModel,
  reserveChipsSpace,
} from "./chips-primitive";

/**
 * 筹码峰的唯一接线处。
 *
 * 个股日 K、分时、自选面板三种图共用同一个 `ChipsPrimitive`（渲染逻辑在
 * `chips-primitive.ts`），但「创建/挂载/同步模型/预留右侧空间/销毁」这套接线原先
 * 在三个组件里各写一遍——任何一处漏改就会出现「个股页有、自选页没有」这类分叉。
 * 这里把它收敛成一个 hook：
 *
 * - 图表重建（主题/高度变化）时自动 detach 旧 primitive、attach 新的；
 * - `chips` 数据或调色板变化时只更新模型并 `requestUpdate()`，不重建图表；
 * - 右侧留白（`reserveChipsSpace`）与容器 resize 监听也在这里，调用方不需要知道；
 * - `enabled === false`（用户关掉筹码）时模型置空，图元不画。
 *
 * 调用方只负责：把 `chartRef/seriesRef/containerRef` 建好、把筹码数据传进来。
 */
export interface ChipsOverlay {
  /** 筹码分布（估算值）；`null` 表示还没有数据。 */
  bins: readonly ChipsPrimitiveBin[] | null;
  /** 该分布对应的收盘价，用于获利/套牢分色与收盘线。 */
  close: number | null;
  /** 估算所属交易日（`YYYY-MM-DD`）。 */
  asOf: string | null;
  /** 90%/70% 成本区间。 */
  band: { low: number; high: number } | null;
  /** 用户偏好：关掉时不绘制。 */
  enabled?: boolean;
}

export function useChipsOverlay<T extends SeriesType>(input: {
  containerRef: RefObject<HTMLDivElement | null>;
  chartRef: RefObject<IChartApi | null>;
  seriesRef: RefObject<ISeriesApi<T, Time> | null>;
  palette: ChartPalette | null;
  chips: ChipsOverlay;
}): void {
  const { containerRef, chartRef, seriesRef, palette, chips } = input;
  const primitiveRef = useRef<ChipsPrimitive | null>(null);
  const modelRef = useRef<ChipsPrimitiveModel | null>(null);

  // Attach/detach on chart (re)creation. `palette` changes exactly when a chart is
  // recreated (each chart re-reads it after `createChart`), so it doubles as the
  // "the refs now point at a live instance" signal without polling.
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const container = containerRef.current;
    if (chart === null || series === null || container === null) return;

    const primitive = new ChipsPrimitive(() => modelRef.current);
    series.attachPrimitive(primitive);
    primitiveRef.current = primitive;
    reserveChipsSpace(chart, container);
    const observer = new ResizeObserver(() => reserveChipsSpace(chart, container));
    observer.observe(container);

    return () => {
      observer.disconnect();
      series.detachPrimitive(primitive);
      primitiveRef.current = null;
    };
  }, [chartRef, seriesRef, containerRef, palette]);

  // Keep the painted model in sync without touching the chart itself.
  useEffect(() => {
    const enabled = chips.enabled !== false;
    modelRef.current =
      enabled && palette !== null && chips.bins !== null && chips.bins.length > 0
        ? {
            bins: chips.bins,
            close: chips.close,
            asOf: chips.asOf,
            band: chips.band,
            palette: {
              up: palette.up,
              down: palette.down,
              text: palette.text,
              baseline: palette.baseline,
            },
          }
        : null;
    primitiveRef.current?.requestUpdate();
  }, [chips.bins, chips.close, chips.asOf, chips.band, chips.enabled, palette]);
}
