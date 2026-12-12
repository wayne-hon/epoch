import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSnapshotScheduler,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_SNAPSHOT_AT,
  DEFAULT_SNAPSHOT_TIMEZONE,
  parseSnapshotAt,
  type SnapshotRunResult,
  type SnapshotSchedulerLogger,
  type SnapshotSchedulerOptions,
} from "../snapshot-scheduler";

/**
 * Offline tests for the daily snapshot scheduler.
 *
 * The registration itself is always injected (`runSnapshot`) and time is always
 * faked (`vi.useFakeTimers` + `setSystemTime`), so nothing here waits ten
 * minutes or touches the database. Instants are written in UTC and chosen so
 * their `Asia/Shanghai` wall clock is explicit: 07:00Z = 15:00, 07:44Z = 15:44,
 * 07:45Z = 15:45, 07:46Z = 15:46.
 */

interface LogLine {
  level: "info" | "warn" | "error";
  context: Record<string, unknown>;
  message: string;
}

function recordingLogger(): { logger: SnapshotSchedulerLogger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const record =
    (level: LogLine["level"]) => (context: Record<string, unknown>, message: string) => {
      lines.push({ level, context, message });
    };
  return { logger: { info: record("info"), warn: record("warn"), error: record("error") }, lines };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function runResult(asOf: string, overrides: Partial<SnapshotRunResult> = {}): SnapshotRunResult {
  return {
    asOf,
    created: true,
    symbolsCount: 289,
    barCount: 331_894,
    universeHash: "ac037cca".padEnd(64, "0"),
    ...overrides,
  };
}

function harness(options: Omit<Partial<SnapshotSchedulerOptions>, "logger" | "runSnapshot"> = {}) {
  const { logger, lines } = recordingLogger();
  const runSnapshot = vi.fn(async (asOf: string): Promise<SnapshotRunResult> => runResult(asOf));
  const scheduler = createSnapshotScheduler({ logger, runSnapshot, ...options });
  return {
    scheduler,
    runSnapshot,
    lines,
    calls: () => runSnapshot.mock.calls.map(([asOf]) => asOf),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  // Friday 2026-12-04, 15:00 Asia/Shanghai.
  vi.setSystemTime(new Date("2026-12-04T07:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("snapshot scheduler cut-off", () => {
  it("runs on the first check at or after the local cut-off, not before it", async () => {
    const { scheduler, calls } = harness({ checkIntervalMs: 10 * 60_000 });
    scheduler.start();

    // Checks at 15:10, 15:20, 15:30 and 15:40 are all before 15:45.
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(calls()).toEqual([]);

    // First check after the cut-off: 15:50.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls()).toEqual(["2026-12-04"]);
    expect(scheduler.lastRunDate).toBe("2026-12-04");
    scheduler.stop();
  });

  it("treats 15:45 as the boundary: nothing at 15:44, a run by 15:46", async () => {
    const { scheduler, calls } = harness({ checkIntervalMs: 60_000 });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(44 * 60_000); // last check: 15:44
    expect(calls()).toEqual([]);

    await vi.advanceTimersByTimeAsync(2 * 60_000); // 15:45 and 15:46
    expect(calls()).toEqual(["2026-12-04"]);
    scheduler.stop();
  });

  it("honours the configured IANA time zone instead of the server zone", async () => {
    // 20:00Z = 15:00 in New York (EST, UTC-5) on 2026-12-04.
    vi.setSystemTime(new Date("2026-12-04T20:00:00.000Z"));
    const { scheduler, calls } = harness({
      checkIntervalMs: 60_000,
      timezone: "America/New_York",
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(44 * 60_000); // 15:44 New York
    expect(calls()).toEqual([]);

    await vi.advanceTimersByTimeAsync(2 * 60_000); // 15:45/15:46 New York
    expect(calls()).toEqual(["2026-12-04"]);
    // In Shanghai this instant is 04:45 on the *next* day; the local date must
    // come from the configured zone, not from UTC or the host.
    expect(scheduler.lastRunDate).toBe("2026-12-04");
    scheduler.stop();
  });
});

describe("snapshot scheduler once-per-day semantics", () => {
  it("does not register the same local day twice", async () => {
    const { scheduler, calls } = harness({ checkIntervalMs: 60_000 });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(46 * 60_000);
    expect(calls()).toEqual(["2026-12-04"]);

    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000); // through 18:46
    expect(calls()).toEqual(["2026-12-04"]);
    scheduler.stop();
  });

  it("registers again on the next local day", async () => {
    const { scheduler, calls } = harness({ checkIntervalMs: 60_000 });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(46 * 60_000); // 2026-12-04 run
    expect(calls()).toEqual(["2026-12-04"]);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000); // through 2026-12-05 15:46
    expect(calls()).toEqual(["2026-12-04", "2026-12-05"]);
    scheduler.stop();
  });

  it("retries on the next check after a failure, then stops repeating", async () => {
    vi.setSystemTime(new Date("2026-12-04T07:44:00.000Z")); // 15:44 Shanghai
    const { scheduler, runSnapshot, calls } = harness({ checkIntervalMs: 60_000 });
    runSnapshot.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));
    scheduler.start();

    await vi.advanceTimersByTimeAsync(60_000); // 15:45 — fails
    expect(calls()).toEqual(["2026-12-04"]);
    expect(scheduler.lastRunDate).toBeNull();

    await vi.advanceTimersByTimeAsync(60_000); // 15:46 — retry succeeds
    expect(calls()).toEqual(["2026-12-04", "2026-12-04"]);
    expect(scheduler.lastRunDate).toBe("2026-12-04");

    await vi.advanceTimersByTimeAsync(30 * 60_000); // no more runs today
    expect(calls()).toHaveLength(2);
    scheduler.stop();
  });

  it("skips a check while the previous registration is still in flight", async () => {
    const { logger, lines } = recordingLogger();
    const slow = deferred<SnapshotRunResult>();
    const slowRunner = vi.fn(() => slow.promise);
    const scheduler = createSnapshotScheduler({
      checkIntervalMs: 60_000,
      runSnapshot: slowRunner,
      logger,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(46 * 60_000); // 15:46 — starts, never settles
    expect(slowRunner).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3 * 60_000); // 15:47..15:49 — skipped
    expect(slowRunner).toHaveBeenCalledTimes(1);
    expect(
      lines.some((line) => line.message.includes("previous registration is still running")),
    ).toBe(true);

    slow.resolve(runResult("2026-12-04"));
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.lastRunDate).toBe("2026-12-04");

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(slowRunner).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });
});

describe("snapshot scheduler lifecycle", () => {
  it("does not run after stop()", async () => {
    const { scheduler, calls } = harness({ checkIntervalMs: 60_000 });
    scheduler.start();
    expect(scheduler.running).toBe(true);

    scheduler.stop();
    expect(scheduler.running).toBe(false);

    await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
    expect(calls()).toEqual([]);
  });

  it("stops after a run without registering the next day", async () => {
    const { scheduler, calls } = harness({ checkIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(46 * 60_000);
    expect(calls()).toHaveLength(1);

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60_000);
    expect(calls()).toHaveLength(1);
  });

  it("logs asOf/created/symbolsCount/barCount on success", async () => {
    const { scheduler, lines } = harness({ checkIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(46 * 60_000);

    const success = lines.find((line) => line.message === "daily snapshot registered");
    expect(success).toBeDefined();
    expect(success?.level).toBe("info");
    expect(success?.context).toMatchObject({
      asOf: "2026-12-04",
      created: true,
      symbolsCount: 289,
      barCount: 331_894,
    });
    expect(lines.some((line) => line.message === "daily snapshot scheduler started")).toBe(true);
    scheduler.stop();
  });

  it("logs the failure and keeps running", async () => {
    const { scheduler, runSnapshot, lines } = harness({ checkIntervalMs: 60_000 });
    runSnapshot.mockRejectedValueOnce(new Error("store unavailable"));
    scheduler.start();

    await vi.advanceTimersByTimeAsync(46 * 60_000);
    const failure = lines.find((line) => line.message.startsWith("daily snapshot failed"));
    expect(failure?.level).toBe("error");
    expect(failure?.context).toMatchObject({ asOf: "2026-12-04" });
    expect(scheduler.running).toBe(true);
    scheduler.stop();
  });

  it("exposes its defaults", () => {
    const { scheduler } = harness();
    expect(scheduler.checkIntervalMs).toBe(DEFAULT_CHECK_INTERVAL_MS);
    expect(scheduler.targetHourLocal).toBe(DEFAULT_SNAPSHOT_AT);
    expect(scheduler.timezone).toBe(DEFAULT_SNAPSHOT_TIMEZONE);
    expect(DEFAULT_CHECK_INTERVAL_MS).toBe(10 * 60_000);
    expect(scheduler.lastRunDate).toBeNull();
  });

  it("rejects invalid timing configuration", () => {
    const { logger } = recordingLogger();
    const runSnapshot = vi.fn(async (asOf: string) => runResult(asOf));
    expect(() => createSnapshotScheduler({ logger, runSnapshot, checkIntervalMs: 0 })).toThrow(
      RangeError,
    );
    expect(() =>
      createSnapshotScheduler({ logger, runSnapshot, targetHourLocal: "25:00" }),
    ).toThrow(RangeError);
    expect(() =>
      createSnapshotScheduler({ logger, runSnapshot, timezone: "Mars/Olympus_Mons" }),
    ).toThrow(RangeError);
  });
});

describe("parseSnapshotAt", () => {
  it("parses HH:MM wall-clock times", () => {
    expect(parseSnapshotAt("15:45")).toBe(945);
    expect(parseSnapshotAt("09:05")).toBe(545);
    expect(parseSnapshotAt("00:00")).toBe(0);
    expect(parseSnapshotAt(" 15:45 ")).toBe(945);
  });

  it("accepts minutes since midnight directly", () => {
    expect(parseSnapshotAt(945)).toBe(945);
    expect(parseSnapshotAt(0)).toBe(0);
  });

  it("rejects impossible values", () => {
    expect(parseSnapshotAt("24:00")).toBeNull();
    expect(parseSnapshotAt("15:60")).toBeNull();
    expect(parseSnapshotAt("15")).toBeNull();
    expect(parseSnapshotAt("quarter past three")).toBeNull();
    expect(parseSnapshotAt(-1)).toBeNull();
    expect(parseSnapshotAt(1_440)).toBeNull();
    expect(parseSnapshotAt(945.5)).toBeNull();
  });
});
