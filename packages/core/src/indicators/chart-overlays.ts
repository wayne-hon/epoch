import type { IndicatorPoint } from "../schemas";
import { sma } from "./moving-averages";

/**
 * Chart overlays (SMA 20/50/200) derived from candles.
 *
 * These are pure functions of the candle series, so the browser computes them
 * instead of downloading a 190KB `/indicators` payload: the symbol page already
 * has the candles, and the API keeps the endpoint for agents/backtests. Both
 * sides call this helper, so there is exactly one definition of what "SMA 20"
 * means (divergence between client and server lines would be a data bug).
 */
export interface OverlayCandle {
  time: string;
  close: number;
}

function toPoints(
  candles: readonly OverlayCandle[],
  series: ReadonlyArray<number | null>,
): IndicatorPoint[] {
  const points: IndicatorPoint[] = [];
  for (let index = 0; index < candles.length; index += 1) {
    const value = series[index];
    if (value == null || !Number.isFinite(value)) continue;
    const candle = candles[index];
    if (candle === undefined) continue;
    points.push({ time: candle.time, value });
  }
  return points;
}

/** Every chart overlay, in one pass over the closes. */
export function smaOverlays(candles: readonly OverlayCandle[]): {
  sma20: IndicatorPoint[];
  sma50: IndicatorPoint[];
  sma200: IndicatorPoint[];
} {
  const closes = candles.map((candle) => candle.close);
  return {
    sma20: toPoints(candles, sma(closes, 20)),
    sma50: toPoints(candles, sma(closes, 50)),
    sma200: toPoints(candles, sma(closes, 200)),
  };
}
