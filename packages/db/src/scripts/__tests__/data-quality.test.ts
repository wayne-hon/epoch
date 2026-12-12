import { describe, expect, it } from "vitest";
import {
  describeImplausibleBars,
  detectImplausibleBars,
  IMPLAUSIBLE_MOVE,
  withoutImplausibleBars,
} from "../data-quality";

/**
 * 数据质量守卫（策略 2026-12-07：以必盈为准，异常用备用数据替换，历史以库为准）。
 *
 * 这里不测「怎么替换」（那是 repair:candles 与降级链的事），只测守卫的判定与
 * 剔除语义：不可能的行情必须被识别出来，且剔除后其余 bar 原样保留。
 */

function bar(date: string, close: number) {
  return { time: `${date}T00:00:00.000Z`, close };
}

describe("detectImplausibleBars", () => {
  it("finds a jump far beyond any A-share limit", () => {
    const bars = [bar("2026-02-13", 100), bar("2026-02-23", 176.1), bar("2026-02-24", 100)];
    const found = detectImplausibleBars(bars);
    // Only the +76.1% step is impossible; the −43.2% return is a big but legal move.
    expect(found).toHaveLength(1);
    expect(found[0]?.date).toBe("2026-02-23");
    expect(found[0]?.move).toBeCloseTo(0.761, 3);
  });

  it("leaves a normal limit-up alone", () => {
    // 20% ChiNext limit and a 10% main-board limit are both legitimate.
    const bars = [
      bar("2026-02-09", 10),
      bar("2026-02-10", 12),
      bar("2026-02-11", 13.2),
      bar("2026-02-12", 11.88),
    ];
    expect(detectImplausibleBars(bars)).toEqual([]);
  });

  it("ignores non-positive closes instead of reporting a 100% move", () => {
    const bars = [bar("2026-02-09", 0), bar("2026-02-10", 10), bar("2026-02-11", 0)];
    expect(detectImplausibleBars(bars)).toEqual([]);
  });

  it("accepts a custom threshold", () => {
    const legal = [bar("2026-02-09", 10), bar("2026-02-10", 14)];
    expect(detectImplausibleBars(legal)).toHaveLength(0);
    // A tighter threshold does flag the +40% step.
    expect(detectImplausibleBars(legal, 0.3)).toHaveLength(1);
    expect(IMPLAUSIBLE_MOVE).toBe(0.5);
  });
});

describe("withoutImplausibleBars", () => {
  it("keeps every other bar and reports what it dropped", () => {
    const bars = [
      bar("2026-02-11", 100),
      bar("2026-02-12", 101),
      bar("2026-02-23", 331),
      bar("2026-02-24", 310),
    ];
    const { kept, dropped } = withoutImplausibleBars(bars);
    // +227.7% is impossible; −6.3% afterwards is a normal day.
    expect(dropped).toHaveLength(1);
    expect(kept.map((entry) => entry.close)).toEqual([100, 101, 310]);
  });

  it("is a no-op for clean data", () => {
    const bars = [bar("2026-02-09", 10), bar("2026-02-10", 10.5)];
    const { kept, dropped } = withoutImplausibleBars(bars);
    expect(dropped).toEqual([]);
    expect(kept).toEqual(bars);
  });
});

describe("describeImplausibleBars", () => {
  it("prints the date and the signed move for the ingest log", () => {
    const text = describeImplausibleBars([
      { date: "2026-02-23", previousClose: 100, close: 331, move: 2.31 },
      { date: "2026-02-24", previousClose: 331, close: 102, move: -0.6918 },
    ]);
    expect(text).toBe("2026-02-23 231.0%, 2026-02-24 -69.2%");
  });
});
