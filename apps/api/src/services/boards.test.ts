import { describe, expect, it } from "vitest";
import { type BoardBar, computeBoards, defaultLimitPct } from "../services/boards";

function bar(symbol: string, day: string, close: number, high = close): BoardBar {
  return {
    symbol,
    name: symbol,
    priceLimitPct: null,
    ts: Date.parse(`${day}T00:00:00.000Z`),
    high,
    close,
  };
}

describe("boards", () => {
  it("derives the A-share limit from the code prefix", () => {
    expect(defaultLimitPct("600519.SH")).toBe(0.1);
    expect(defaultLimitPct("300750.SZ")).toBe(0.2);
    expect(defaultLimitPct("688981.SH")).toBe(0.2);
    expect(defaultLimitPct("830799.BJ")).toBe(0.3);
  });

  it("counts consecutive limit-ups newest first", () => {
    const days = ["2026-11-27", "2026-11-28", "2026-12-01", "2026-12-02", "2026-12-03"];
    const closes = [10, 11, 12.1, 13.31, 14.641];
    const snapshot = computeBoards(
      days.map((day, index) => bar("600000.SH", day, closes[index] as number)),
      { asOf: "2026-12-04T00:00:00.000Z" },
    );
    expect(snapshot.limitUp).toHaveLength(1);
    expect(snapshot.limitUp[0]?.consecutive).toBe(4);
    expect(snapshot.tradingDate).toBe("2026-12-03");
  });

  it("separates near-limit and broken-board rows", () => {
    const snapshot = computeBoards(
      [
        bar("600000.SH", "2026-12-02", 10),
        bar("600000.SH", "2026-12-03", 10.85),
        bar("600001.SH", "2026-12-02", 10),
        bar("600001.SH", "2026-12-03", 10.4, 11.0),
      ],
      { asOf: "2026-12-04T00:00:00.000Z" },
    );
    expect(snapshot.nearLimit.map((row) => row.symbol)).toEqual(["600000.SH"]);
    expect(snapshot.broken.map((row) => row.symbol)).toEqual(["600001.SH"]);
  });

  it("ignores a series with a single bar", () => {
    const snapshot = computeBoards([bar("600000.SH", "2026-12-03", 10)], {
      asOf: "2026-12-04T00:00:00.000Z",
    });
    expect(snapshot.limitUp).toHaveLength(0);
    expect(snapshot.nearLimit).toHaveLength(0);
  });
});
