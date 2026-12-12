import { cnMarket } from "@epoch/core";
import { describe, expect, it } from "vitest";
import { isBusyError, resolveDefaultAsOf, shanghaiDateKey, withBusyRetry } from "../snapshot";

/**
 * Pure helpers behind `pnpm db:snapshot`.
 *
 * The registration path itself is exercised by the repository tests and by the
 * real-database run documented in `docs/operations/daily-snapshot-ops.md`; these
 * tests pin the parts the CLI adds: the Beijing-calendar default day and the
 * SQLITE_BUSY retry policy. No database and no network are touched.
 */

function dayKey(instant: string): string {
  return new Date(instant).toISOString().slice(0, 10);
}

describe("shanghaiDateKey", () => {
  it("uses the Beijing calendar day, not the UTC day", () => {
    // 16:30Z = 00:30 next day in Shanghai.
    expect(shanghaiDateKey(new Date("2026-12-04T16:30:00.000Z"))).toBe("2026-12-05");
    // 15:59Z = 23:59 same day in Shanghai.
    expect(shanghaiDateKey(new Date("2026-12-04T15:59:00.000Z"))).toBe("2026-12-04");
    // 16:00Z = midnight in Shanghai.
    expect(shanghaiDateKey(new Date("2026-12-04T16:00:00.000Z"))).toBe("2026-12-05");
  });
});

describe("resolveDefaultAsOf", () => {
  it("returns today on a normal trading day", () => {
    // Friday 2026-12-04, 15:00 Shanghai.
    expect(resolveDefaultAsOf(new Date("2026-12-04T07:00:00.000Z"))).toBe("2026-12-04");
  });

  it("skips weekends", () => {
    // Saturday 2026-12-05, 10:00 Shanghai → previous Friday.
    expect(resolveDefaultAsOf(new Date("2026-12-05T02:00:00.000Z"))).toBe("2026-12-04");
    // Sunday 2026-12-06, 10:00 Shanghai → same previous Friday.
    expect(resolveDefaultAsOf(new Date("2026-12-06T02:00:00.000Z"))).toBe("2026-12-04");
  });

  it("skips exchange holidays", () => {
    // 2026-10-01 is a National Day holiday (Thursday); 2026-09-30 is a trading day.
    expect(resolveDefaultAsOf(new Date("2026-10-01T02:00:00.000Z"))).toBe("2026-09-30");
  });

  it("rolls over at Shanghai midnight before resolving the day", () => {
    // Saturday 00:30 Shanghai is still "Saturday" for the calendar walk.
    expect(resolveDefaultAsOf(new Date("2026-12-04T16:30:00.000Z"))).toBe("2026-12-04");
  });

  it("falls back to today when the calendar cannot resolve a trading day", () => {
    // A definition whose holiday table covers the whole lookback window: every
    // candidate is closed, so the honest answer is "today" rather than an older
    // day pulled from an out-of-date calendar table.
    const today = "2026-12-04";
    const holidays = Array.from({ length: 20 }, (_, index) => {
      const instant = new Date(Date.UTC(2026, 10, 20) + index * 86_400_000);
      return dayKey(instant.toISOString());
    });
    const definition = { ...cnMarket.definition, holidays };
    expect(holidays).toContain(today);
    expect(resolveDefaultAsOf(new Date("2026-12-04T07:00:00.000Z"), definition)).toBe(today);
  });
});

describe("isBusyError", () => {
  it("recognises SQLite busy/locked errors", () => {
    expect(isBusyError({ errcode: 5 })).toBe(true);
    expect(isBusyError({ errcode: 6 })).toBe(true);
    expect(isBusyError(new Error("SQLITE_BUSY: database is locked"))).toBe(true);
    expect(isBusyError(new Error("database table is locked"))).toBe(true);
  });

  it("ignores everything else", () => {
    expect(isBusyError(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed"))).toBe(false);
    expect(isBusyError({ errcode: 19, message: "constraint" })).toBe(false);
    expect(isBusyError(undefined)).toBe(false);
    expect(isBusyError("SQLITE_BUSY")).toBe(false);
  });
});

describe("withBusyRetry", () => {
  it("retries transient busy failures and returns the successful result", async () => {
    let attempts = 0;
    const value = await withBusyRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("SQLITE_BUSY: database is locked");
        return "ok";
      },
      { attempts: 4, delayMs: 0 },
    );
    expect(value).toBe("ok");
    expect(attempts).toBe(3);
  });

  it("does not retry a non-busy failure", async () => {
    let attempts = 0;
    await expect(
      withBusyRetry(
        async () => {
          attempts += 1;
          throw new Error("Unknown instrument(s) for snapshot: NOPE.SH");
        },
        { attempts: 4, delayMs: 0 },
      ),
    ).rejects.toThrow(/Unknown instrument/);
    expect(attempts).toBe(1);
  });

  it("surfaces the final busy error when the budget is exhausted", async () => {
    let attempts = 0;
    await expect(
      withBusyRetry(
        async () => {
          attempts += 1;
          throw new Error("SQLITE_BUSY: database is locked");
        },
        { attempts: 3, delayMs: 0 },
      ),
    ).rejects.toThrow(/SQLITE_BUSY/);
    expect(attempts).toBe(3);
  });
});
