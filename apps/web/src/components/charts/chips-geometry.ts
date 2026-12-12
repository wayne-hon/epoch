/**
 * Bar geometry for the chip mountain (筹码峰).
 *
 * The gutter is `gutterWidth` wide and sits against the price axis. Two anchor
 * modes exist because the direction is a display choice, not data:
 *
 * - `"right"` (原实现): bars grow from the right edge of the gutter leftwards,
 *   `x = gutterWidth - width`. The silhouette's apex faces left.
 * - `"left"` (当前): bars grow from the gutter's left edge (the boundary with the
 *   candles) rightwards, `x = 0`. The apex faces the price axis, which reads more
 *   naturally against the numbers it belongs to.
 *
 * This lived inside a component at first and used `paneWidth - width`, pushing every
 * bar outside the 180px SVG — the mountain was invisible although the distribution
 * was correct. Keeping the arithmetic in a pure module (and unit-testing both
 * anchors) makes that regression impossible to reintroduce silently.
 */
export type ChipBarAlign = "left" | "right";

export function chipBarGeometry(
  weight: number,
  maxWeight: number,
  gutterWidth: number,
  align: ChipBarAlign = "right",
): { width: number; x: number } {
  const width = Math.max(1, (weight / Math.max(maxWeight, 1e-9)) * Math.max(0, gutterWidth - 4));
  const anchored = align === "left" ? 0 : Math.max(0, gutterWidth - width);
  return { width, x: anchored };
}
