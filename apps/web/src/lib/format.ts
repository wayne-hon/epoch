/** Formats a ratio (0.1234) as an unsigned percentage. */
export function formatRatio(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`;
}
