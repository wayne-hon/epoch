import { assertPeriod, type Series, sma } from "./moving-averages";

/**
 * Relative Strength Index using Wilder's smoothing.
 *
 * Flat windows yield 50, a window with only gains yields 100 and a window with
 * only losses yields 0 — the conventional limits.
 */
export function rsi(values: readonly number[], period = 14): Series {
  assertPeriod(period);
  const out: Series = new Array(values.length).fill(null);
  if (values.length <= period) return out;

  let averageGain = 0;
  let averageLoss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = (values[i] as number) - (values[i - 1] as number);
    if (change >= 0) averageGain += change;
    else averageLoss -= change;
  }
  averageGain /= period;
  averageLoss /= period;

  const toRsi = (gain: number, loss: number): number => {
    if (gain === 0 && loss === 0) return 50;
    if (loss === 0) return 100;
    if (gain === 0) return 0;
    const rs = gain / loss;
    return 100 - 100 / (1 + rs);
  };

  out[period] = toRsi(averageGain, averageLoss);

  for (let i = period + 1; i < values.length; i += 1) {
    const change = (values[i] as number) - (values[i - 1] as number);
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    averageGain = (averageGain * (period - 1) + gain) / period;
    averageLoss = (averageLoss * (period - 1) + loss) / period;
    out[i] = toRsi(averageGain, averageLoss);
  }

  return out;
}

export interface BollingerBands {
  upper: Series;
  middle: Series;
  lower: Series;
}

/**
 * Bollinger Bands using the population standard deviation of the window, the
 * convention used by most charting platforms.
 */
export function bollinger(values: readonly number[], period = 20, multiplier = 2): BollingerBands {
  assertPeriod(period);
  const middle = sma(values, period);
  const upper: Series = new Array(values.length).fill(null);
  const lower: Series = new Array(values.length).fill(null);

  for (let i = period - 1; i < values.length; i += 1) {
    const mean = middle[i];
    if (mean == null) continue;

    let variance = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const diff = (values[j] as number) - mean;
      variance += diff * diff;
    }
    const deviation = Math.sqrt(variance / period);
    upper[i] = mean + multiplier * deviation;
    lower[i] = mean - multiplier * deviation;
  }

  return { upper, middle, lower };
}

export interface MacdResult {
  macd: Series;
  signal: Series;
  histogram: Series;
}

/**
 * Moving Average Convergence Divergence. The signal line is an EMA of the
 * defined portion of the MACD line, then re-aligned to the input series.
 */
export function macd(
  values: readonly number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9,
): MacdResult {
  assertPeriod(fastPeriod, "fastPeriod");
  assertPeriod(slowPeriod, "slowPeriod");
  assertPeriod(signalPeriod, "signalPeriod");
  if (fastPeriod >= slowPeriod) {
    throw new RangeError("fastPeriod must be shorter than slowPeriod");
  }

  const fast = exponential(values, fastPeriod);
  const slow = exponential(values, slowPeriod);

  const macdLine: Series = new Array(values.length).fill(null);
  let firstDefined = -1;
  for (let i = 0; i < values.length; i += 1) {
    const fastValue = fast[i];
    const slowValue = slow[i];
    if (fastValue == null || slowValue == null) continue;
    macdLine[i] = fastValue - slowValue;
    if (firstDefined === -1) firstDefined = i;
  }

  const signal: Series = new Array(values.length).fill(null);
  const histogram: Series = new Array(values.length).fill(null);
  if (firstDefined === -1) return { macd: macdLine, signal, histogram };

  const definedMacd = macdLine
    .slice(firstDefined)
    .filter((value): value is number => value != null);
  const signalValues = exponential(definedMacd, signalPeriod);
  for (let j = 0; j < signalValues.length; j += 1) {
    const value = signalValues[j];
    if (value == null) continue;
    const index = firstDefined + j;
    signal[index] = value;
    const macdValue = macdLine[index];
    if (macdValue != null) histogram[index] = macdValue - value;
  }

  return { macd: macdLine, signal, histogram };
}

/** Internal EMA that accepts a nullable-free array without re-validating. */
function exponential(values: readonly number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let seed = 0;
  for (let i = 0; i < period; i += 1) seed += values[i] as number;
  let previous = seed / period;
  out[period - 1] = previous;
  const multiplier = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    previous = ((values[i] as number) - previous) * multiplier + previous;
    out[i] = previous;
  }
  return out;
}
