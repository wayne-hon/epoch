import { describe, expect, it } from "vitest";
import {
  type AutomationCondition,
  type AutomationSchedule,
  conditionMetricValue,
  matchesCondition,
  nextDailyRun,
} from "./automations";

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function schedule(time: string, daysOfWeek = ALL_DAYS): AutomationSchedule {
  return { time, daysOfWeek };
}

describe("nextDailyRun", () => {
  it("returns today's occurrence when it is still in the future", () => {
    const from = new Date(2026, 11, 12, 8, 0, 0); // Saturday
    expect(nextDailyRun(schedule("09:30"), from)).toEqual(new Date(2026, 11, 12, 9, 30, 0));
  });

  it("rolls to tomorrow once today's time has passed", () => {
    const from = new Date(2026, 11, 12, 9, 30, 0);
    expect(nextDailyRun(schedule("09:30"), from)).toEqual(new Date(2026, 11, 13, 9, 30, 0));
  });

  it("skips days that are not selected", () => {
    const from = new Date(2026, 11, 12, 10, 0, 0); // Saturday
    const next = nextDailyRun(schedule("09:30", [1]), from); // Monday only
    expect(next.getDay()).toBe(1);
    expect(next.getTime()).toBeGreaterThan(from.getTime());
  });

  it("returns the same instant exactly at the boundary only once", () => {
    const at = new Date(2026, 11, 12, 9, 30, 0);
    expect(nextDailyRun(schedule("09:30"), at).getTime()).toBe(
      new Date(2026, 11, 13, 9, 30, 0).getTime(),
    );
  });
});

describe("condition matching", () => {
  const quote = { price: 100, changePercent: 0.0512 };

  function condition(patch: Partial<AutomationCondition>): AutomationCondition {
    return { symbol: "600519.SH", metric: "price", operator: "gte", value: 100, ...patch };
  }

  it("compares prices in yuan", () => {
    expect(matchesCondition(condition({ value: 99 }), quote)).toBe(true);
    expect(matchesCondition(condition({ value: 101 }), quote)).toBe(false);
    expect(matchesCondition(condition({ value: 101, operator: "lte" }), quote)).toBe(true);
  });

  it("compares change percent in percent units", () => {
    const change = condition({ metric: "changePercent", value: 5 });
    expect(conditionMetricValue(change, quote)).toBeCloseTo(5.12, 5);
    expect(matchesCondition(change, quote)).toBe(true);
    expect(matchesCondition({ ...change, value: 6 }, quote)).toBe(false);
    expect(matchesCondition({ ...change, value: 6, operator: "lte" }, quote)).toBe(true);
  });
});
