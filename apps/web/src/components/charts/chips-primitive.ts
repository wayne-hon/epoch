import type { CanvasRenderingTarget2D } from "fancy-canvas";
import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  Time,
} from "lightweight-charts";
import { chipBarGeometry } from "./chips-geometry";

/**
 * 筹码峰画在**图表画布内部**（lightweight-charts 的 series primitive）。
 *
 * 之前它是一个覆盖在图表上的 `<div>` + SVG，位置依赖 ResizeObserver 量出来的
 * paneWidth/paneHeight 和 `series.coordinateToPrice` 反推——分时图里 pane 高度是
 * 「容器高度 − 时间轴」，而那张图的成交量子图占了下半部分，于是筹码被画到了
 * 成交量区域，与价格轴对不上。
 *
 * 改成 primitive 后：渲染器直接拿到 series，`priceToCoordinate()` 就是权威的
 * 价格→像素映射，缩放/平移/子图布局全部由库负责，没有第二套测量逻辑。
 *
 * 读法（同花顺式横条）：条长 = 该价位筹码量，**永远与价格轴对齐**，横条从与 K 线的
 * 分界处向右生长（山峰朝向价格轴，读数更直观）；获利盘红、套牢盘绿；
 * 90%/70% 成本区间带；峰值线与收盘线带标价。放大后可见价格窗口变窄时，把窗口内的
 * bin 聚合进约 2.5px 的像素行——分布保持连续，同时又如实跟随着价格轴缩放（放大时
 * 同一座山被摊开）。视口之外的筹码在上下边缘以百分比汇总，绝不丢弃。
 */

/** One chip bin: the price level and its share of the estimated float. */
export interface ChipsPrimitiveBin {
  price: number;
  weight: number;
}

/** Everything the renderer needs; read lazily so React can swap it per frame. */
export interface ChipsPrimitiveModel {
  bins: readonly ChipsPrimitiveBin[];
  close: number | null;
  asOf: string | null;
  band: { low: number; high: number } | null;
  palette: {
    up: string;
    down: string;
    text: string;
    baseline: string;
  };
}

/** Gutter width as a share of the pane, clamped to a readable band (media px). */
const GUTTER_RATIO = 0.18;
const GUTTER_MIN = 96;
const GUTTER_MAX = 180;

/** Gutter width in media px for a given pane width (same rule the renderer uses). */
export function chipsGutterWidth(paneWidth: number): number {
  return Math.min(GUTTER_MAX, Math.max(GUTTER_MIN, paneWidth * GUTTER_RATIO));
}

/**
 * Reserve the gutter as empty space on the right of the time axis.
 *
 * The ladder is painted inside the pane, so without this it covers the newest
 * candles. `rightOffset` is measured in **bars**, so it is derived from the
 * current bar spacing (which changes on zoom); the value is only re-applied when
 * it actually differs, otherwise the range change would loop.
 */
export function reserveChipsSpace(
  chart: import("lightweight-charts").IChartApi,
  container: HTMLElement,
): void {
  try {
    const paneWidth = Math.max(0, container.clientWidth - chart.priceScale("right").width());
    if (paneWidth <= 0) return;
    const gutter = chipsGutterWidth(paneWidth);
    const barSpacing = chart.timeScale().options().barSpacing || 6;
    const desired = Math.ceil((gutter + 6) / barSpacing);
    const current = chart.timeScale().options().rightOffset ?? 0;
    if (current !== desired) chart.timeScale().applyOptions({ rightOffset: desired });
  } catch {
    // The chart may already be disposed (tab switch); reserving space is cosmetic.
  }
}

/**
 * Remove a chart after the current animation frame.
 *
 * Next dev runs React StrictMode (mount → unmount → remount). Calling
 * `chart.remove()` synchronously inside the unmount cleanup tears the canvas
 * binding down while lightweight-charts still has a frame queued, which throws
 * "Object is disposed" from its internal draw loop. Deferring one frame lets that
 * frame drain first; the disposed instance is unreachable either way.
 */
export function disposeChart(chart: import("lightweight-charts").IChartApi): void {
  requestAnimationFrame(() => {
    try {
      chart.remove();
    } catch {
      // Already disposed (or the container vanished) — nothing left to release.
    }
  });
}
/** Linear interpolation of the chip profile at one price (0 outside the range). */
function interpolateWeight(bins: readonly ChipsPrimitiveBin[], price: number): number {
  if (bins.length === 0) return 0;
  const first = bins[0] as ChipsPrimitiveBin;
  const last = bins[bins.length - 1] as ChipsPrimitiveBin;
  if (price < first.price || price > last.price) return 0;
  let low = 0;
  let high = bins.length - 1;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const middleBin = bins[middle] as ChipsPrimitiveBin;
    if (middleBin.price <= price) low = middle;
    else high = middle;
  }
  const left = bins[low] as ChipsPrimitiveBin;
  const right = bins[high] as ChipsPrimitiveBin;
  const span = right.price - left.price;
  if (!(span > 0)) return left.weight;
  const ratio = (price - left.price) / span;
  return left.weight + (right.weight - left.weight) * ratio;
}

export class ChipsPrimitive implements ISeriesPrimitive<Time> {
  private params: SeriesAttachedParameter<Time> | null = null;
  /** Stable view object: the library caches by array/object identity. */
  private readonly views: readonly IPrimitivePaneView[];

  constructor(private readonly read: () => ChipsPrimitiveModel | null) {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target: CanvasRenderingTarget2D) => this.draw(target),
    };
    this.views = [
      {
        renderer: () => renderer,
        zOrder: (): PrimitivePaneViewZOrder => "top",
      },
    ];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.params = param;
  }

  detached(): void {
    this.params = null;
  }

  /** The library caches views; data changes go through `requestUpdate()` only. */
  updateAllViews(): void {}

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  /** Ask the chart to repaint (called when the model or the theme changes). */
  requestUpdate(): void {
    this.params?.requestUpdate();
  }

  private draw(target: CanvasRenderingTarget2D): void {
    const params = this.params;
    const model = this.read();
    if (params === null || model === null || model.bins.length === 0) return;
    const series = params.series as ISeriesApi<"Candlestick", Time>;

    target.useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context;
      const ratioX = scope.horizontalPixelRatio;
      const ratioY = scope.verticalPixelRatio;
      const width = scope.bitmapSize.width / ratioX;
      const height = scope.bitmapSize.height / ratioY;
      if (width <= 0 || height <= 0) return;

      const gutter = Math.min(GUTTER_MAX, Math.max(GUTTER_MIN, width * GUTTER_RATIO));
      const left = width - gutter;
      const yOf = (price: number): number | null => {
        const coordinate = series.priceToCoordinate(price);
        return coordinate === null ? null : Number(coordinate);
      };

      ctx.save();
      ctx.scale(ratioX, ratioY);
      try {
        this.paint(ctx, model, { width, height, gutter, left, yOf });
      } finally {
        ctx.restore();
      }
    });
  }

  private paint(
    ctx: CanvasRenderingContext2D,
    model: ChipsPrimitiveModel,
    layout: {
      width: number;
      height: number;
      gutter: number;
      left: number;
      yOf: (price: number) => number | null;
    },
  ): void {
    const { width, height, gutter, left, yOf } = layout;
    const { palette } = model;
    const profit = palette.up;
    const locked = palette.down;
    const ink = palette.text;
    const baseline = palette.baseline;

    // The visible price range comes from the pane itself: no second measurement.
    const topPrice = this.params?.series.coordinateToPrice(0) ?? null;
    const bottomPrice = this.params?.series.coordinateToPrice(height) ?? null;
    if (topPrice === null || bottomPrice === null) return;
    const visibleHigh = Math.max(Number(topPrice), Number(bottomPrice));
    const visibleLow = Math.min(Number(topPrice), Number(bottomPrice));

    const totalWeight = model.bins.reduce((sum, bin) => sum + bin.weight, 0);
    if (!(totalWeight > 0)) return;

    // Separator between the candles and the gutter.
    ctx.strokeStyle = baseline;
    ctx.globalAlpha = 0.28;
    ctx.beginPath();
    ctx.moveTo(left, 0);
    ctx.lineTo(left, height);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Cost band (90% / 70%): shaded region, boundaries clamped to the viewport.
    if (model.band !== null) {
      const bandTop = yOf(model.band.high);
      const bandBottom = yOf(model.band.low);
      if (bandTop !== null && bandBottom !== null) {
        const from = Math.max(0, Math.min(bandTop, bandBottom));
        const to = Math.min(height, Math.max(bandTop, bandBottom));
        if (to - from > 1) {
          ctx.fillStyle = baseline;
          ctx.globalAlpha = 0.08;
          ctx.fillRect(left, from, gutter, to - from);
          ctx.globalAlpha = 0.35;
          ctx.setLineDash([2, 2]);
          for (const boundary of [bandTop, bandBottom]) {
            if (boundary < 0 || boundary > height) continue;
            ctx.beginPath();
            ctx.moveTo(left, boundary);
            ctx.lineTo(width, boundary);
            ctx.stroke();
          }
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }
    }

    /**
     * Price→pixel profile, evaluated per row.
     *
     * The ladder is always mapped to the price axis (that is its meaning). Bin
     * spacing is coarse (60 bins over the whole chip range), so at most zoom levels
     * neighbouring bins land several pixels apart and drawing one bar per bin leaves
     * gaps — which reads as "scattered" instead of a mountain. Interpolating the chip
     * profile between neighbouring bins gives every ~2px row a value: the mountain is
     * continuous at any zoom, and zooming in still spreads the same distribution out
     * because the row price comes from the live price scale.
     */
    const sortedBins = [...model.bins].sort((left, right) => left.price - right.price);
    const rowHeight = 2;
    const rows = Math.max(1, Math.ceil(height / rowHeight));
    const rowPrices: number[] = [];
    const rowWeights: number[] = [];
    let maxRowWeight = 0;
    for (let index = 0; index < rows; index += 1) {
      const y = index * rowHeight + rowHeight / 2;
      const price = this.params?.series.coordinateToPrice(y) ?? null;
      if (price === null) continue;
      const value = Number(price);
      rowPrices.push(value);
      rowWeights.push(interpolateWeight(sortedBins, value));
      maxRowWeight = Math.max(maxRowWeight, rowWeights[rowWeights.length - 1] as number);
    }

    if (maxRowWeight > 0) {
      for (let index = 0; index < rowWeights.length; index += 1) {
        const weight = rowWeights[index] as number;
        if (!(weight > 0)) continue;
        const geometry = chipBarGeometry(weight, maxRowWeight, gutter, "left");
        const rowPrice = rowPrices[index] as number;
        ctx.fillStyle = model.close === null || rowPrice <= model.close ? profit : locked;
        ctx.globalAlpha = 0.8;
        ctx.fillRect(
          left + geometry.x,
          index * rowHeight,
          geometry.width,
          Math.max(1, rowHeight - 0.4),
        );
      }
      ctx.globalAlpha = 1;
    }

    // Chips outside the viewport are summarised at the edges — never dropped.
    let above = 0;
    let below = 0;
    for (const bin of model.bins) {
      if (bin.price > visibleHigh) above += bin.weight;
      else if (bin.price < visibleLow) below += bin.weight;
    }
    // Peak: the price band holding the most chips (drawn only if it is in view).
    const peak = model.bins.reduce<ChipsPrimitiveBin | null>(
      (best, bin) => (best === null || bin.weight > best.weight ? bin : best),
      null,
    );
    const peakPrice = peak?.price ?? null;

    // Chips outside the viewport are summarised at the edges — never dropped.
    for (const [weight, side] of [
      [above, "above"],
      [below, "below"],
    ] as const) {
      if (!(weight > 0)) continue;
      const geometry = chipBarGeometry(weight, totalWeight, gutter, "left");
      ctx.fillStyle = side === "above" ? profit : locked;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(left + geometry.x, side === "above" ? 0 : height - 5, geometry.width, 5);
      ctx.globalAlpha = 1;
      const percent = Math.round(weight * 1000) / 10;
      ctx.fillStyle = ink;
      ctx.font = "8px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "left";
      ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
      ctx.shadowBlur = 2;
      ctx.fillText(
        `${side === "above" ? "▲" : "▼"} ${percent}%`,
        left + 2,
        side === "above" ? 9 : height - 16,
      );
      ctx.shadowBlur = 0;
    }

    // Peak line: only when the peak itself is inside the viewport.
    if (peakPrice !== null && peakPrice >= visibleLow && peakPrice <= visibleHigh) {
      const peakY = yOf(peakPrice);
      if (peakY !== null) {
        ctx.strokeStyle = profit;
        ctx.globalAlpha = 0.55;
        ctx.setLineDash([3, 2]);
        ctx.beginPath();
        ctx.moveTo(left, peakY);
        ctx.lineTo(width, peakY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = ink;
        ctx.font = "8px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "right";
        ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
        ctx.shadowBlur = 2;
        ctx.fillText(peakPrice.toFixed(2), width - 2, Math.max(8, peakY - 2));
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
      }
    }

    // Last close line.
    if (model.close !== null && model.close > 0) {
      const closeY = yOf(model.close);
      if (closeY !== null && closeY >= 0 && closeY <= height) {
        ctx.strokeStyle = baseline;
        ctx.globalAlpha = 0.75;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(left, closeY);
        ctx.lineTo(width, closeY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = ink;
        ctx.font = "8px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "right";
        ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
        ctx.shadowBlur = 2;
        ctx.fillText(model.close.toFixed(2), width - 2, Math.max(8, closeY - 3));
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
      }
    }

    // Band boundary prices, clamped.
    if (model.band !== null) {
      const bandTop = yOf(model.band.high);
      const bandBottom = yOf(model.band.low);
      ctx.fillStyle = ink;
      ctx.globalAlpha = 0.7;
      ctx.font = "7px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "right";
      ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
      ctx.shadowBlur = 2;
      if (bandTop !== null && bandTop >= 0 && bandTop <= height) {
        ctx.fillText(model.band.high.toFixed(2), width - 2, Math.max(8, bandTop + 8));
      }
      if (bandBottom !== null && bandBottom >= 0 && bandBottom <= height) {
        ctx.fillText(model.band.low.toFixed(2), width - 2, Math.min(height - 12, bandBottom - 2));
      }
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 1;
    }

    // The estimate's as-of date.
    if (model.asOf !== null) {
      ctx.fillStyle = ink;
      ctx.font = "8px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "left";
      ctx.fillText(model.asOf.slice(5), left, height - 4);
    }
  }
}
