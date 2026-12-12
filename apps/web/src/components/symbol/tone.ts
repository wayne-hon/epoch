/**
 * A-share quote colour convention: **red means up, green means down**.
 *
 * The design tokens were named after the Western convention (`up` is green,
 * `down` is red), so Chinese quotes deliberately swap them at the last step:
 * a positive move paints with `text-down` (red) and a negative move with
 * `text-up` (green). Every module keeps that swap in one place instead of
 * scattering conditional class names, which is what stopped earlier screens
 * from drifting back to green-up.
 */
export function quoteToneClass(value: number): string {
  return value >= 0 ? "text-down" : "text-up";
}

/** The same swap expressed as the `Stat` component's `tone` prop. */
export function statTone(value: number): "up" | "down" {
  return value >= 0 ? "down" : "up";
}

/**
 * `true` only for usable numbers. `null` (no source) and `undefined` (block not
 * loaded) both mean "show 暂无", never 0 — a zero volume is a real value and
 * must not be confused with missing data.
 */
export function hasNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
