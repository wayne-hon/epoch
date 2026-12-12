import type { Candle, IndicatorPoint, IndicatorSeries, Interval } from "@epoch/core";
import { macd, rsi, smaOverlays } from "@epoch/core";

function toPoints(
  candles: readonly Candle[],
  series: ReadonlyArray<number | null>,
): IndicatorPoint[] {
  const points: IndicatorPoint[] = [];
  for (let index = 0; index < candles.length; index += 1) {
    const value = series[index];
    if (value == null || !Number.isFinite(value)) continue;
    points.push({ time: (candles[index] as Candle).time, value });
  }
  return points;
}

/** Builds every overlay and oscillator the chart needs in a single pass. */
export function buildIndicatorSeries(
  candles: readonly Candle[],
  symbol: string,
  interval: Interval,
): IndicatorSeries {
  const closes = candles.map((candle) => candle.close);
  const rsiSeries = rsi(closes, 14);
  const macdSeries = macd(closes, 12, 26, 9);

  return {
    symbol,
    interval,
    overlays: smaOverlays(candles),
    oscillators: {
      rsi14: toPoints(candles, rsiSeries),
    },
    macd: {
      macd: toPoints(candles, macdSeries.macd),
      signal: toPoints(candles, macdSeries.signal),
      histogram: toPoints(candles, macdSeries.histogram),
    },
  };
}
