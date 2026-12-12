import { describe, expect, it } from "vitest";
import { clampBounds, DOCK_MIN_HEIGHT, DOCK_MIN_WIDTH } from "./use-floating-window";

const viewport = { width: 1280, height: 800 };

describe("clampBounds", () => {
  it("keeps the window inside the viewport", () => {
    expect(clampBounds({ x: -200, y: -100, width: 460, height: 600 }, viewport)).toEqual({
      x: 8,
      y: 8,
      width: 460,
      height: 600,
    });
    expect(clampBounds({ x: 5000, y: 5000, width: 460, height: 600 }, viewport)).toEqual({
      x: viewport.width - 460 - 8,
      y: viewport.height - 600 - 8,
      width: 460,
      height: 600,
    });
  });

  it("never shrinks below the usable minimum", () => {
    expect(clampBounds({ x: 10, y: 10, width: 10, height: 10 }, viewport)).toEqual({
      x: 10,
      y: 10,
      width: DOCK_MIN_WIDTH,
      height: DOCK_MIN_HEIGHT,
    });
  });

  it("fits a viewport smaller than the minimum", () => {
    const result = clampBounds(
      { x: 0, y: 0, width: 900, height: 900 },
      { width: 320, height: 300 },
    );
    expect(result.width).toBeLessThanOrEqual(304);
    expect(result.height).toBeLessThanOrEqual(284);
    expect(result.x).toBeGreaterThanOrEqual(8);
    expect(result.y).toBeGreaterThanOrEqual(8);
  });
});
