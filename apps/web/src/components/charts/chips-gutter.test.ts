import { describe, expect, it } from "vitest";
import { chipBarGeometry } from "./chips-geometry";

/**
 * The chip mountain is drawn inside a gutter SVG that is only `gutterWidth` wide,
 * with bars growing leftwards from its right edge. Regression guard: an earlier
 * version positioned bars with `paneWidth - width`, so every bar landed outside
 * the 180px SVG and the mountain was invisible even though the data was correct.
 */
describe("chipBarGeometry", () => {
  const gutter = 180;

  it("pins the widest bin to the left edge of the gutter", () => {
    const { width, x } = chipBarGeometry(0.2, 0.2, gutter);
    expect(width).toBe(gutter - 4);
    expect(x).toBe(4);
  });

  it("keeps every bar inside [0, gutterWidth]", () => {
    for (const weight of [0.001, 0.01, 0.05, 0.2]) {
      const { width, x } = chipBarGeometry(weight, 0.2, gutter);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + width).toBeLessThanOrEqual(gutter + 1e-9);
    }
  });

  it("gives a visible minimum width to a tiny bin", () => {
    const { width, x } = chipBarGeometry(1e-6, 1, gutter);
    expect(width).toBeGreaterThanOrEqual(1);
    expect(x).toBeLessThanOrEqual(gutter);
  });

  it("degrades safely on an empty/zero max weight", () => {
    const { width, x } = chipBarGeometry(0, 0, gutter);
    expect(Number.isFinite(width)).toBe(true);
    expect(Number.isFinite(x)).toBe(true);
    expect(x + width).toBeLessThanOrEqual(gutter + 1e-9);
  });

  it("anchors bars at the left edge when the mountain faces right", () => {
    const { width, x } = chipBarGeometry(0.2, 0.2, gutter, "left");
    expect(x).toBe(0);
    expect(width).toBe(gutter - 4);
  });

  it("keeps right-facing bars inside the gutter too", () => {
    for (const weight of [0.001, 0.05, 0.2]) {
      const { width, x } = chipBarGeometry(weight, 0.2, gutter, "left");
      expect(x).toBe(0);
      expect(x + width).toBeLessThanOrEqual(gutter + 1e-9);
    }
  });
});
