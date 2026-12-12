import { describe, expect, it } from "vitest";
import { BUSY_RETRY_DEFAULTS, isBusyError, withBusyRetry } from "./busy";

describe("isBusyError", () => {
  it("recognises every SQLite locked message form", () => {
    expect(isBusyError(new Error("SQLITE_BUSY: database is locked"))).toBe(true);
    expect(isBusyError(new Error("SQLITE_LOCKED"))).toBe(true);
    expect(isBusyError(new Error("database table is locked"))).toBe(true);
    expect(isBusyError(new Error("database is locked"))).toBe(true);
  });

  it("rejects non-errors and unrelated failures", () => {
    expect(isBusyError("SQLITE_BUSY")).toBe(false);
    expect(isBusyError(null)).toBe(false);
    expect(isBusyError(undefined)).toBe(false);
    expect(isBusyError(new Error("UNIQUE constraint failed"))).toBe(false);
    expect(isBusyError({ message: 42 })).toBe(false);
  });

  it("honours the extended result code node:sqlite reports", () => {
    expect(isBusyError({ errcode: 5, message: "something else" })).toBe(true);
    expect(isBusyError({ errcode: 6 })).toBe(true);
    expect(isBusyError({ errcode: 19 })).toBe(false);
    expect(isBusyError({ errcode: "5" })).toBe(false);
  });
});

describe("withBusyRetry", () => {
  it("returns the value without retrying when the operation succeeds", async () => {
    let calls = 0;
    const value = await withBusyRetry(
      async () => {
        calls += 1;
        return "ok";
      },
      { attempts: 3 },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(1);
  });

  it("retries busy errors with linear backoff and then succeeds", async () => {
    const delays: number[] = [];
    let calls = 0;
    const value = await withBusyRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("SQLITE_BUSY: database is locked");
        return calls;
      },
      {
        attempts: 5,
        delayMs: 10,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(value).toBe(3);
    expect(delays).toEqual([10, 20]);
  });

  it("gives up after the configured attempts and rethrows the busy error", async () => {
    let calls = 0;
    await expect(
      withBusyRetry(
        async () => {
          calls += 1;
          throw new Error("SQLITE_BUSY");
        },
        { attempts: 3, sleep: async () => {} },
      ),
    ).rejects.toThrow(/SQLITE_BUSY/);
    expect(calls).toBe(3);
  });

  it("does not retry errors that are not lock contention", async () => {
    let calls = 0;
    await expect(
      withBusyRetry(
        async () => {
          calls += 1;
          throw new Error("UNIQUE constraint failed: candles.instrument_id");
        },
        { attempts: 5, sleep: async () => {} },
      ),
    ).rejects.toThrow(/UNIQUE/);
    expect(calls).toBe(1);
  });

  it("exposes defaults that are conservative for a shared dev database", () => {
    expect(BUSY_RETRY_DEFAULTS.attempts).toBeGreaterThanOrEqual(3);
    expect(BUSY_RETRY_DEFAULTS.delayMs).toBeGreaterThan(0);
  });
});
