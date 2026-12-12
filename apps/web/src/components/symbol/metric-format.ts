import { formatCompact, formatNumber, formatPercent, formatPrice, formatVolume } from "@epoch/core";
import type { MetricDraft } from "./metrics-model";

/**
 * One formatter for every metric row, shared by the indicator and capital panels.
 *
 * `null` means 「暂无」 and must be rendered as such by the caller — the function
 * never turns missing data into `0` or `—`-with-a-value.
 */
export function formatMetricValue(row: MetricDraft, currency: string): string | null {
  const value = row.value;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  switch (row.format) {
    case "price":
      return formatPrice(value, currency);
    case "percent":
      return formatPercent(value);
    case "ratio":
      // A level (turnover, amplitude, volatility), not a change: no sign.
      return `${(value * 100).toFixed(2)}%`;
    case "number":
      return formatNumber(value, 2);
    case "compact":
      return formatCompact(value, currency);
    case "shares":
      return formatCompact(value);
    case "volume":
      return formatVolume(value);
  }
}
