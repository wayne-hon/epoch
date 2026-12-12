import type { Candle } from "../schemas";
import { average as mean, stdev as standardDeviation } from "../utils/math";
import { assertPeriod, type Series } from "./moving-averages";

/** True range for every bar; the first bar uses high - low. */
export function trueRange(candles: readonly Candle[]): Series {
  const out: Series = new Array(candles.length).fill(null);
  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i] as Candle;
    if (i === 0) {
      out[i] = candle.high - candle.low;
      continue;
    }
    const previousClose = (candles[i - 1] as Candle).close;
    out[i] = Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    );
  }
  return out;
}

/** Average True Range using Wilder's smoothing. */
export function atr(candles: readonly Candle[], period = 14): Series {
  assertPeriod(period);
  const ranges = trueRange(candles);
  const out: Series = new Array(candles.length).fill(null);
  if (candles.length < period) return out;

  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += ranges[i] as number;
  let previous = sum / period;
  out[period - 1] = previous;

  for (let i = period; i < candles.length; i += 1) {
    previous = (previous * (period - 1) + (ranges[i] as number)) / period;
    out[i] = previous;
  }
  return out;
}

/** Simple (not log) period-over-period returns, aligned with the input. */
export function returns(values: readonly number[]): Series {
  const out: Series = new Array(values.length).fill(null);
  for (let i = 1; i < values.length; i += 1) {
    const previous = values[i - 1] as number;
    if (previous === 0) continue;
    out[i] = (values[i] as number) / previous - 1;
  }
  return out;
}

export { mean, standardDeviation };

/** Annualised volatility of close-to-close returns. */
export function annualizedVolatility(values: readonly number[], periodsPerYear = 252): number {
  if (values.length < 3) return 0;
  const periodReturns = returns(values).filter((value): value is number => value != null);
  return standardDeviation(periodReturns) * Math.sqrt(periodsPerYear);
}

/** Maximum peak-to-trough drawdown of an equity curve, expressed as a ratio. */
export function maxDrawdown(equity: readonly number[]): number {
  if (equity.length === 0) return 0;
  let peak = equity[0] as number;
  let worst = 0;
  for (const value of equity) {
    if (value > peak) peak = value;
    if (peak === 0) continue;
    const drawdown = value / peak - 1;
    if (drawdown < worst) worst = drawdown;
  }
  return worst;
}

export function sharpeRatio(
  periodReturns: readonly number[],
  {
    riskFreeRate = 0,
    periodsPerYear = 252,
  }: { riskFreeRate?: number; periodsPerYear?: number } = {},
): number {
  if (periodReturns.length < 2) return 0;
  const excess = periodReturns.map((value) => value - riskFreeRate / periodsPerYear);
  const deviation = standardDeviation(excess);
  if (deviation === 0) return 0;
  return (mean(excess) / deviation) * Math.sqrt(periodsPerYear);
}
