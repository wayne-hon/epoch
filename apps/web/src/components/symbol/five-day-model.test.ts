import { describe, expect, it } from "vitest";
import type { MinuteBar } from "@/lib/queries";
import {
  aggregateFiveDays,
  buildFiveDayRows,
  FIVE_DAY_STEP_SECONDS,
  fiveDayAxisTicks,
  resolveFiveDayBaseline,
} from "./five-day-model";

function bar(
  time: string,
  open: number,
  close: number,
  { high = Math.max(open, close), low = Math.min(open, close), volume = 100 } = {},
): MinuteBar {
  return { time, open, high, low, close, volume };
}

/** Five sessions of two 5-minute bars each, all on one clock pair. */
function fiveDays(): MinuteBar[] {
  const bars: MinuteBar[] = [];
  for (let day = 1; day <= 5; day += 1) {
    const date = `2026-12-0${day}`;
    bars.push(bar(`${date} 09:35:00`, 10 + day / 10, 10 + day / 10 + 0.05));
    bars.push(bar(`${date} 09:40:00`, 10 + day / 10 + 0.05, 10 + day / 10 + 0.1));
  }
  return bars;
}

describe("buildFiveDayRows", () => {
  it("places bars on an ordinal axis with real dates and clocks", () => {
    const rows = buildFiveDayRows(
      [
        bar("2026-12-02 09:35:00", 10, 10.2, { volume: 100 }),
        bar("2026-12-02 09:40:00", 10.2, 10.1, { volume: 100 }),
        bar("2026-12-03 09:35:00", 10.1, 10.4, { volume: 100 }),
      ],
      10.1,
    );
    expect(rows.map((row) => row.clock)).toEqual(["09:35", "09:40", "09:35"]);
    expect(rows.map((row) => row.date)).toEqual(["2026-12-02", "2026-12-02", "2026-12-03"]);
    expect(rows.map((row) => row.label)).toEqual(["12-02 09:35", "12-02 09:40", "12-03 09:35"]);
    expect(rows.map((row) => row.dayIndex)).toEqual([0, 0, 1]);
    expect((rows[1]?.time ?? 0) - (rows[0]?.time ?? 0)).toBe(FIVE_DAY_STEP_SECONDS);
    // Overnight is one slot: 12-03 09:35 follows 12-02 09:40 without a gap.
    expect((rows[2]?.time ?? 0) - (rows[1]?.time ?? 0)).toBe(FIVE_DAY_STEP_SECONDS);
  });

  it("sorts unordered bars and drops broken rows", () => {
    const rows = buildFiveDayRows([
      bar("2026-12-02 09:40:00", 10.2, 10.1),
      { ...bar("2026-12-02 09:45:00", 10, 10.1), close: Number.NaN },
      { ...bar("not-a-date", 10, 10.1) },
      bar("2026-12-02 09:35:00", 10, 10.2),
    ]);
    expect(rows.map((row) => row.clock)).toEqual(["09:35", "09:40"]);
    expect(rows[0]?.price).toBe(10.2);
  });

  it("accumulates VWAP across the whole window from turnover", () => {
    const rows = buildFiveDayRows([
      { ...bar("2026-12-02 09:35:00", 10, 10, { volume: 100 }), amount: 1_000 },
      { ...bar("2026-12-02 09:40:00", 12, 12, { volume: 100 }), amount: 1_200 },
      { ...bar("2026-12-03 09:35:00", 11, 11, { volume: 300 }), amount: 3_300 },
    ]);
    expect(rows[0]?.average).toBeCloseTo(10);
    expect(rows[1]?.average).toBeCloseTo(11);
    // 5,500 / 500 — the day boundary does not reset the running average.
    expect(rows[2]?.average).toBeCloseTo(11);
  });

  it("falls back to close × volume when the vendor omits turnover", () => {
    const rows = buildFiveDayRows([
      bar("2026-12-02 09:35:00", 10, 10, { volume: 100 }),
      bar("2026-12-02 09:40:00", 20, 20, { volume: 100 }),
    ]);
    expect(rows[0]?.average).toBeCloseTo(10);
    expect(rows[1]?.average).toBeCloseTo(15);
  });

  it("colours each bar against the previous close, seeded by the baseline", () => {
    const rows = buildFiveDayRows(
      [
        bar("2026-12-02 09:35:00", 10, 10, { volume: 100 }),
        bar("2026-12-02 09:40:00", 10, 10.2, { volume: 100 }),
        bar("2026-12-02 09:45:00", 10.2, 10.2, { volume: 100 }),
      ],
      10.1,
    );
    expect(rows.map((row) => row.tone)).toEqual(["down", "up", "flat"]);
  });

  it("returns an empty series for an empty window", () => {
    expect(buildFiveDayRows([])).toEqual([]);
  });
});

describe("aggregateFiveDays", () => {
  it("builds daily OHLC and volume, with the change versus the prior close", () => {
    const rows = buildFiveDayRows(
      [
        bar("2026-12-01 09:35:00", 10, 11, { high: 11.5, low: 9.9, volume: 100 }),
        bar("2026-12-01 14:00:00", 11, 12, { high: 12.2, volume: 50 }),
        bar("2026-12-02 09:35:00", 12, 11, { volume: 30 }),
      ],
      9,
    );
    const days = aggregateFiveDays(rows, 9);
    expect(days).toHaveLength(2);
    expect(days[0]).toMatchObject({
      date: "2026-12-01",
      open: 10,
      close: 12,
      high: 12.2,
      low: 9.9,
      volume: 150,
    });
    expect(days[0]?.changePct).toBeCloseTo(12 / 9 - 1);
    expect(days[1]?.changePct).toBeCloseTo(11 / 12 - 1);
  });

  it("leaves the first day's change null when the baseline is unknown", () => {
    const rows = buildFiveDayRows([bar("2026-12-01 09:35:00", 10, 11)]);
    const days = aggregateFiveDays(rows);
    expect(days).toHaveLength(1);
    expect(days[0]?.changePct).toBeNull();
  });
});

describe("resolveFiveDayBaseline", () => {
  it("takes the last close before the window starts", () => {
    const baseline = resolveFiveDayBaseline(fiveDays(), [
      { time: "2026-11-28 00:00:00", close: 9.5 },
      { time: "2026-11-30 00:00:00", close: 10.5 },
      { time: "2026-12-01 00:00:00", close: 99 },
      { time: "2026-12-02 00:00:00", close: 99 },
    ]);
    expect(baseline).toBe(10.5);
  });

  it("returns undefined when no earlier session is stored", () => {
    expect(
      resolveFiveDayBaseline(fiveDays(), [{ time: "2026-12-01 00:00:00", close: 10.5 }]),
    ).toBeUndefined();
    expect(resolveFiveDayBaseline([], [{ time: "2026-11-28 00:00:00", close: 9.5 }])).toBe(
      undefined,
    );
  });

  it("skips malformed daily rows", () => {
    const baseline = resolveFiveDayBaseline(fiveDays(), [
      { time: "2026-11-28 00:00:00", close: Number.NaN },
      { time: "2026-11-27 00:00:00", close: 8.5 },
    ]);
    expect(baseline).toBe(8.5);
  });
});

describe("fiveDayAxisTicks", () => {
  it("labels every session by date and anchors the right edge with the clock", () => {
    const rows = buildFiveDayRows(fiveDays());
    const ticks = fiveDayAxisTicks(rows);
    expect(ticks.map((tick) => tick.label)).toEqual([
      "12-01",
      "12-02",
      "12-03",
      "12-04",
      "12-05",
      "09:40",
    ]);
    expect(ticks[0]?.position).toBe(0);
    expect(ticks.at(-1)?.position).toBe(1);
    for (let index = 1; index < ticks.length; index += 1) {
      expect(ticks[index]?.position).toBeGreaterThan(ticks[index - 1]?.position ?? 0);
    }
  });

  it("handles a single session and an empty window", () => {
    const oneDay = buildFiveDayRows([
      bar("2026-12-02 09:35:00", 10, 10.1),
      bar("2026-12-02 15:00:00", 10.1, 10.2),
    ]);
    const ticks = fiveDayAxisTicks(oneDay);
    expect(ticks[0]?.label).toBe("12-02");
    expect(ticks.at(-1)?.label).toBe("15:00");
    expect(fiveDayAxisTicks([])).toEqual([]);
  });
});
