import { describe, expect, it } from "vitest";
import type { MarketPoolRow, MarketPoolsResponse } from "@/lib/queries";
import {
  clampPoolDate,
  formatPoolAmount,
  formatPoolClock,
  formatPoolCount,
  formatPoolRate,
  formatPoolRow,
  formatPoolSealTime,
  latestTradingDay,
  POOL_CELL_PLACEHOLDER,
  POOL_TABS,
  poolColumns,
  poolRowCount,
  shanghaiDateKey,
  summarizePools,
} from "./pool-model";

function row(overrides: Partial<MarketPoolRow> = {}): MarketPoolRow {
  return {
    symbol: "600001.SH",
    name: "name-600001",
    price: 12.34,
    changePercent: 0.1,
    ...overrides,
  };
}

function ok(rows: MarketPoolRow[]): MarketPoolsResponse {
  return { status: "ok", data: { pool: "limit_up", date: "2026-12-04", rows } };
}

const unavailable: MarketPoolsResponse = { status: "unavailable", note: "non-trading day" };

describe("pool row formatting", () => {
  it("trims seal clocks to the minute and dashes missing values", () => {
    expect(formatPoolClock("09:31:02")).toBe("09:31");
    expect(formatPoolClock(undefined)).toBe(POOL_CELL_PLACEHOLDER);
  });

  it("renders first → last seal times and collapses equal clocks", () => {
    expect(formatPoolSealTime(row({ firstSealTime: "09:31:02", lastSealTime: "14:02:11" }))).toBe(
      "09:31–14:02",
    );
    expect(formatPoolSealTime(row({ firstSealTime: "09:31:02", lastSealTime: "09:31:02" }))).toBe(
      "09:31",
    );
    expect(formatPoolSealTime(row({ lastSealTime: "13:05:00" }))).toBe("13:05");
    expect(formatPoolSealTime(row())).toBe(POOL_CELL_PLACEHOLDER);
  });

  it("formats amounts compactly per locale", () => {
    expect(formatPoolAmount(100_000_000, "en-US")).toBe("100M");
    expect(formatPoolAmount(100_000_000, "zh-CN")).toBe("1亿");
    expect(formatPoolAmount(undefined, "en-US")).toBe(POOL_CELL_PLACEHOLDER);
    expect(formatPoolAmount(-1, "en-US")).toBe(POOL_CELL_PLACEHOLDER);
  });

  it("formats turnover ratios without a sign and counts as integers", () => {
    expect(formatPoolRate(0.1234, "en-US")).toBe("12.34%");
    expect(formatPoolRate(undefined, "en-US")).toBe(POOL_CELL_PLACEHOLDER);
    expect(formatPoolCount(3)).toBe("3");
    expect(formatPoolCount(undefined)).toBe(POOL_CELL_PLACEHOLDER);
  });

  it("formats a whole row from the wire fields", () => {
    const cells = formatPoolRow(
      row({
        boardCount: 3,
        firstSealTime: "09:31:02",
        sealAmount: 250_000_000,
        brokenCount: 1,
        turnoverRate: 0.052,
        amount: 1_200_000_000,
      }),
      "en-US",
    );
    expect(cells).toEqual({
      price: "¥12.34",
      boardCount: "3",
      sealTime: "09:31",
      sealAmount: "250M",
      brokenCount: "1",
      turnoverRate: "5.2%",
      amount: "1.2B",
    });
  });
});

describe("pool columns", () => {
  it("always keeps name / price / change", () => {
    expect(poolColumns([])).toEqual(["name", "price", "change"]);
    expect(poolColumns([row()])).toEqual(["name", "price", "change"]);
  });

  it("adds a column only when the pool actually publishes the field", () => {
    expect(poolColumns([row({ boardCount: 2, sealAmount: 1 })])).toEqual([
      "name",
      "price",
      "change",
      "boardCount",
      "sealAmount",
    ]);
    const broken = poolColumns([
      row({ brokenCount: 2, firstSealTime: "10:01:00", turnoverRate: 0.2 }),
    ]);
    expect(broken).toContain("sealTime");
    expect(broken).toContain("brokenCount");
    expect(broken).toContain("turnoverRate");
    expect(broken).not.toContain("sealAmount");
    // Order is stable regardless of which row carries which field.
    expect(broken.slice(0, 3)).toEqual(["name", "price", "change"]);
  });
});

describe("sentiment summary", () => {
  it("counts rows per pool and marks the block available", () => {
    expect(
      summarizePools({
        limit_up: ok([row(), row({ symbol: "600002.SH" })]),
        broken: ok([row()]),
        strong: unavailable,
      }),
    ).toEqual({ limitUp: 2, broken: 1, strong: null, available: true });
  });

  it("distinguishes unreadable from empty and marks all-unavailable", () => {
    expect(summarizePools({})).toEqual({
      limitUp: null,
      broken: null,
      strong: null,
      available: false,
    });
    expect(poolRowCount(ok([]))).toBe(0);
    expect(poolRowCount(unavailable)).toBeNull();
    expect(poolRowCount(undefined)).toBeNull();
    expect(POOL_TABS).toEqual(["limit_up", "broken", "strong"]);
  });
});

describe("trading-date bounds", () => {
  it("reads the date on the Shanghai clock, not the browser's", () => {
    // 16:30 UTC is already the next day in Shanghai.
    expect(shanghaiDateKey(new Date("2026-12-06T16:30:00Z"))).toBe("2026-12-07");
    expect(shanghaiDateKey(new Date("2026-12-06T04:00:00Z"))).toBe("2026-12-06");
  });

  it("falls back to the previous trading day when today is a weekend", () => {
    // 2026-12-06 is a Sunday; the previous session is Friday 2026-12-04.
    expect(latestTradingDay(new Date("2026-12-06T04:00:00Z"))).toBe("2026-12-04");
    // ...and a weekday resolves to itself.
    expect(latestTradingDay(new Date("2026-12-04T04:00:00Z"))).toBe("2026-12-04");
  });

  it("caps picked dates at today and repairs malformed ones", () => {
    const now = new Date("2026-12-04T04:00:00Z");
    expect(clampPoolDate("2026-12-03", now)).toBe("2026-12-03");
    expect(clampPoolDate("2026-12-04", now)).toBe("2026-12-04");
    expect(clampPoolDate("2026-12-31", now)).toBe("2026-12-04");
    expect(clampPoolDate("", now)).toBe("2026-12-04");
    expect(clampPoolDate("not-a-date", now)).toBe("2026-12-04");
  });
});
