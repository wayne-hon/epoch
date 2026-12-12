import { sma } from "../indicators/moving-averages";
import type { Candle } from "../schemas";

/**
 * A strategy decides the *target exposure* (0 = flat, 1 = fully invested) at
 * each close. Execution happens on the next bar's open, which keeps the engine
 * free of look-ahead bias.
 */
export interface Strategy {
  readonly id: string;
  readonly name: string;
  targetExposure(candles: readonly Candle[]): number[];
}

export interface SmaCrossStrategy extends Strategy {
  readonly kind: "sma_cross";
  readonly fast: number;
  readonly slow: number;
}

export function smaCrossStrategy(fast: number, slow: number): SmaCrossStrategy {
  if (!Number.isInteger(fast) || fast < 2) throw new RangeError("fast must be an integer >= 2");
  if (!Number.isInteger(slow) || slow <= fast) {
    throw new RangeError("slow must be an integer greater than fast");
  }

  return {
    id: `sma_cross_${fast}_${slow}`,
    kind: "sma_cross",
    name: `SMA ${fast}/${slow} crossover`,
    fast,
    slow,
    targetExposure(candles) {
      const closes = candles.map((candle) => candle.close);
      const fastSeries = sma(closes, fast);
      const slowSeries = sma(closes, slow);
      return closes.map((_, index) => {
        const fastValue = fastSeries[index];
        const slowValue = slowSeries[index];
        if (fastValue == null || slowValue == null) return 0;
        return fastValue > slowValue ? 1 : 0;
      });
    },
  };
}
