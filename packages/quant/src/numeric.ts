/** Normal CDF via Abramowitz–Stegun 7.1.26. Max abs error ~1.5e-7. */
export function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    0.254829592 * t -
    0.284496736 * t ** 2 +
    1.421413741 * t ** 3 -
    1.453152027 * t ** 4 +
    1.061405429 * t ** 5;
  const erf = 1 - poly * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/** Inverse normal CDF (Acklam's algorithm). */
export function normalPpf(p: number): number {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;

  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

  const low = 0.02425;
  const high = 1 - low;

  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p > high) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

import { average as mean, stdev, variance } from "@epoch/core";

/**
 * Dispersion helpers are re-exported from `@epoch/core` so the quant engine and
 * the indicator library cannot drift apart on Sharpe/volatility definitions.
 */
export { mean, stdev, variance };

/** Sample skewness (Fisher–Pearson, 0 for a symmetric sample). */
export function skewness(values: readonly number[]): number {
  const n = values.length;
  if (n < 3) return 0;
  const mu = mean(values);
  const sigma = stdev(values);
  if (sigma === 0) return 0;
  let total = 0;
  for (const value of values) total += ((value - mu) / sigma) ** 3;
  return (n / ((n - 1) * (n - 2))) * total;
}

/** Non-excess kurtosis: 3 for a normal sample. */
export function kurtosis(values: readonly number[]): number {
  const n = values.length;
  if (n < 4) return 3;
  const mu = mean(values);
  const sigma = stdev(values);
  if (sigma === 0) return 3;
  let total = 0;
  for (const value of values) total += ((value - mu) / sigma) ** 4;
  const excess =
    (n * (n + 1) * total) / ((n - 1) * (n - 2) * (n - 3)) -
    (3 * (n - 1) ** 2) / ((n - 2) * (n - 3));
  return excess + 3;
}

/** Annualised Sharpe from per-period returns. */
export function annualisedSharpe(returns: readonly number[], periodsPerYear: number): number {
  const sigma = stdev(returns);
  if (sigma === 0) return 0;
  return (mean(returns) / sigma) * Math.sqrt(periodsPerYear);
}

export function maxDrawdown(equity: readonly number[]): number {
  let peak = Number.NEGATIVE_INFINITY;
  let worst = 0;
  for (const value of equity) {
    peak = Math.max(peak, value);
    if (peak > 0) worst = Math.min(worst, value / peak - 1);
  }
  return worst;
}

/** Deterministic PRNG so every calibration run is reproducible. */
export function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
