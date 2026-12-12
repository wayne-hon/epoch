import { describe, expect, it } from "vitest";
import {
  DESK_FRAME_PADDING,
  DESK_GAP,
  DESK_MIN_WIDTH,
  DESK_TICKER_HEIGHT,
  DESK_TOOLBAR_HEIGHT,
  deskBudget,
  fitsViewport,
  frameHeight,
  HEADER_HEIGHT_MID,
  HEADER_HEIGHT_WIDE,
  headerHeightFor,
  rowsThatFit,
  splitHeight,
} from "./desk-layout";

describe("header height per breakpoint", () => {
  it("keeps the measured header contract at each width", () => {
    expect(headerHeightFor(1920)).toBe(HEADER_HEIGHT_WIDE);
    expect(headerHeightFor(1440)).toBe(HEADER_HEIGHT_WIDE);
    expect(headerHeightFor(1366)).toBe(HEADER_HEIGHT_WIDE);
    expect(headerHeightFor(1365)).toBe(HEADER_HEIGHT_MID);
    expect(headerHeightFor(1024)).toBe(HEADER_HEIGHT_MID);
    expect(headerHeightFor(DESK_MIN_WIDTH - 1)).toBeNull();
    expect(headerHeightFor(390)).toBeNull();
  });
});

describe("one-screen budget", () => {
  it("subtracts the header from the viewport", () => {
    expect(frameHeight(900, HEADER_HEIGHT_WIDE)).toBe(843);
    expect(frameHeight(1080, HEADER_HEIGHT_WIDE)).toBe(1023);
    expect(frameHeight(700, HEADER_HEIGHT_MID)).toBe(607);
    expect(frameHeight(10, 50)).toBe(0);
    expect(frameHeight(Number.NaN, 50)).toBe(0);
  });

  it("subtracts padding, toolbar, ticker and outer gaps from the frame", () => {
    const budget = deskBudget({
      viewportHeight: 900,
      headerHeight: HEADER_HEIGHT_WIDE,
    });
    expect(budget.frame).toBe(843);
    expect(budget.chrome).toBe(
      DESK_FRAME_PADDING * 2 + DESK_TOOLBAR_HEIGHT + DESK_TICKER_HEIGHT + DESK_GAP * 2,
    );
    expect(budget.grid).toBe(843 - budget.chrome);
    expect(budget.grid).toBeGreaterThan(700);
  });

  it("never returns a negative grid", () => {
    const budget = deskBudget({ viewportHeight: 100, headerHeight: HEADER_HEIGHT_WIDE });
    expect(budget.frame).toBe(43);
    expect(budget.grid).toBeGreaterThanOrEqual(0);
  });

  it("splits a fixed height into panels that add back up exactly", () => {
    const parts = splitHeight(751, [2, 2, 1]);
    expect(parts).toHaveLength(3);
    // The parts fill everything but the two gaps between them.
    expect(parts.reduce((sum, part) => sum + part, 0) + DESK_GAP * 2).toBeCloseTo(751, 9);
    expect(parts[0]).toBeCloseTo(parts[1] ?? Number.NaN, 9);

    const equal = splitHeight(389, [1, 1]);
    expect(equal[0]).toBeCloseTo((389 - DESK_GAP) / 2, 9);
    expect(splitHeight(389, [])).toEqual([]);
    expect(splitHeight(0, [1, 1])).toEqual([0, 0]);
  });

  it("is the rule the e2e suite asserts, with a 1px rounding tolerance", () => {
    expect(fitsViewport(900, 900)).toBe(true);
    expect(fitsViewport(899, 900)).toBe(true);
    expect(fitsViewport(901, 900)).toBe(true);
    expect(fitsViewport(902, 900)).toBe(false);
    expect(fitsViewport(Number.NaN, 900)).toBe(false);
  });

  it("derives how many compact rows fit", () => {
    expect(rowsThatFit({ availableHeight: 370, rowHeight: 22 })).toBe(16);
    expect(rowsThatFit({ availableHeight: 370 - 18, rowHeight: 22 })).toBe(16);
    expect(rowsThatFit({ availableHeight: 108 - 18, rowHeight: 22 })).toBe(4);
    expect(rowsThatFit({ availableHeight: 40, rowHeight: 22, min: 3 })).toBe(3);
    expect(rowsThatFit({ availableHeight: 1_000, rowHeight: 22, max: 12 })).toBe(12);
    expect(rowsThatFit({ availableHeight: 0, rowHeight: 22, min: 4 })).toBe(4);
  });
});
