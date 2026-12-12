export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function safeDivide(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return numerator / denominator;
}

export function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

export function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return sum(values) / values.length;
}

/**
 * Sample variance (n − 1 denominator).
 *
 * Canonical implementation for the whole monorepo: indicators and the quant
 * engine both consume these three helpers instead of keeping private copies, so
 * a Sharpe or volatility computed in two places cannot silently disagree.
 */
export function variance(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mu = average(values);
  let total = 0;
  for (const value of values) {
    const diff = value - mu;
    total += diff * diff;
  }
  return total / (values.length - 1);
}

/** Sample standard deviation (n − 1 denominator). */
export function stdev(values: readonly number[]): number {
  return Math.sqrt(variance(values));
}
