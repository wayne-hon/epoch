import { describe, expect, it } from "vitest";
import {
  addDrawing,
  createDrawingId,
  DRAWING_STORAGE_PREFIX,
  type Drawing,
  drawingStorageKey,
  fibonacciLadder,
  finalizeDrawing,
  isDrawing,
  MAX_DRAWINGS,
  needsTwoPoints,
  parseDrawings,
  removeDrawing,
  serializeDrawings,
} from "./drawing-model";

const trend: Drawing = {
  id: "t1",
  kind: "trend",
  from: { time: "2026-01-05", price: 100 },
  to: { time: "2026-02-05", price: 120 },
};

describe("drawing persistence", () => {
  it("round-trips a valid drawing list", () => {
    const drawings: Drawing[] = [
      { id: "h1", kind: "horizontal", price: 123.45 },
      { id: "v1", kind: "vertical", time: "2026-03-02" },
      trend,
      {
        id: "r1",
        kind: "rect",
        from: { time: "2026-01-01", price: 10 },
        to: { time: "2026-01-09", price: 20 },
      },
      {
        id: "f1",
        kind: "fibonacci",
        from: { time: "2026-01-01", price: 100 },
        to: { time: "2026-02-01", price: 80 },
      },
    ];
    const restored = parseDrawings(serializeDrawings(drawings));
    expect(restored).toEqual(drawings);
  });

  it("accepts a {drawings} envelope and drops malformed entries", () => {
    const payload = JSON.stringify({
      drawings: [
        { id: "ok", kind: "horizontal", price: 5 },
        { id: "bad-kind", kind: "circle", price: 5 },
        { id: "bad-price", kind: "horizontal", price: -1 },
        { kind: "vertical", time: "2026-01-01" },
        null,
      ],
    });
    expect(parseDrawings(payload)).toEqual([{ id: "ok", kind: "horizontal", price: 5 }]);
  });

  it("never throws on garbage storage", () => {
    expect(parseDrawings(null)).toEqual([]);
    expect(parseDrawings("not json")).toEqual([]);
    expect(parseDrawings("{}")).toEqual([]);
    expect(parseDrawings("42")).toEqual([]);
  });

  it("caps the stored list and keeps the newest drawings", () => {
    const many = Array.from(
      { length: MAX_DRAWINGS + 5 },
      (_, index): Drawing => ({
        id: `h${index}`,
        kind: "horizontal",
        price: 10 + index,
      }),
    );
    const restored = parseDrawings(serializeDrawings(many));
    expect(restored).toHaveLength(MAX_DRAWINGS);
    expect(restored.at(-1)?.id).toBe(`h${MAX_DRAWINGS + 4}`);
  });

  it("keys the storage per symbol", () => {
    expect(drawingStorageKey("600519.sh")).toBe(`${DRAWING_STORAGE_PREFIX}600519.SH`);
    expect(drawingStorageKey("AAPL")).toBe(`${DRAWING_STORAGE_PREFIX}AAPL`);
  });
});

describe("drawing model", () => {
  it("knows which tools need two clicks", () => {
    expect(needsTwoPoints("trend")).toBe(true);
    expect(needsTwoPoints("rect")).toBe(true);
    expect(needsTwoPoints("fibonacci")).toBe(true);
    expect(needsTwoPoints("horizontal")).toBe(false);
    expect(needsTwoPoints("vertical")).toBe(false);
  });

  it("finalises one-click tools from a single anchor", () => {
    const anchor = { time: "2026-01-05", price: 99.5 };
    const horizontal = finalizeDrawing("horizontal", anchor);
    expect(horizontal).toMatchObject({ kind: "horizontal", price: 99.5 });
    const vertical = finalizeDrawing("vertical", anchor);
    expect(vertical).toMatchObject({ kind: "vertical", time: "2026-01-05" });
  });

  it("refuses a two-point tool until the second anchor arrives", () => {
    expect(finalizeDrawing("trend", { time: "2026-01-05", price: 100 })).toBeNull();
    expect(finalizeDrawing("rect", { time: "2026-01-05", price: 100 })).toBeNull();
  });

  it("appends, caps and removes", () => {
    const one = addDrawing([], trend);
    expect(one).toHaveLength(1);
    expect(removeDrawing(one, "t1")).toEqual([]);
    expect(removeDrawing(one, "missing")).toHaveLength(1);
  });

  it("validates shapes defensively", () => {
    expect(isDrawing(trend)).toBe(true);
    expect(
      isDrawing({
        id: "x",
        kind: "trend",
        from: { time: "", price: 1 },
        to: { time: "a", price: 1 },
      }),
    ).toBe(false);
    expect(isDrawing({ id: "", kind: "horizontal", price: 1 })).toBe(false);
    expect(isDrawing({ id: "x", kind: "horizontal", price: Number.NaN })).toBe(false);
  });

  it("creates unique ids", () => {
    expect(createDrawingId()).not.toBe(createDrawingId());
  });
});

describe("fibonacciLadder", () => {
  it("interpolates the standard ratios between the anchors", () => {
    const ladder = fibonacciLadder(100, 200);
    expect(ladder).toHaveLength(7);
    expect(ladder[0]).toMatchObject({ ratio: 0, price: 100 });
    expect(ladder.at(-1)).toMatchObject({ ratio: 1, price: 200 });
    expect(ladder.find((level) => level.ratio === 0.5)?.price).toBe(150);
    expect(ladder.map((level) => level.label)).toContain("61.8%");
  });

  it("mirrors for an upward drag", () => {
    const ladder = fibonacciLadder(200, 100);
    expect(ladder.find((level) => level.ratio === 0.5)?.price).toBe(150);
    expect(fibonacciLadder(Number.NaN, 1)).toEqual([]);
  });
});
