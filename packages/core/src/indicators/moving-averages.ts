export type Series = Array<number | null>;

export function assertPeriod(period: number, label = "period"): void {
  if (!Number.isInteger(period) || period < 1) {
    throw new RangeError(`${label} must be a positive integer, received ${period}`);
  }
}

/**
 * Simple moving average. Values before the first full window are `null`, which
 * keeps the result aligned index-for-index with the input series.
 */
export function sma(values: readonly number[], period: number): Series {
  assertPeriod(period);
  const out: Series = new Array(values.length).fill(null);
  if (values.length < period) return out;

  let windowSum = 0;
  for (let i = 0; i < values.length; i += 1) {
    windowSum += values[i] as number;
    if (i >= period) {
      windowSum -= values[i - period] as number;
    }
    if (i >= period - 1) {
      out[i] = windowSum / period;
    }
  }
  return out;
}

/**
 * Exponential moving average, seeded with the SMA of the first window.
 */
export function ema(values: readonly number[], period: number): Series {
  assertPeriod(period);
  const out: Series = new Array(values.length).fill(null);
  if (values.length < period) return out;

  let seed = 0;
  for (let i = 0; i < period; i += 1) {
    seed += values[i] as number;
  }
  let previous = seed / period;
  out[period - 1] = previous;

  const multiplier = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    previous = ((values[i] as number) - previous) * multiplier + previous;
    out[i] = previous;
  }
  return out;
}

export function smaLast(values: readonly number[], period: number): number | null {
  const series = sma(values, period);
  return series[series.length - 1] ?? null;
}

export function emaLast(values: readonly number[], period: number): number | null {
  const series = ema(values, period);
  return series[series.length - 1] ?? null;
}
