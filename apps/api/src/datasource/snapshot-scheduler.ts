/**
 * In-process daily snapshot scheduler: the "freeze the day's coverage" job
 * without a human curl or an external cron daemon.
 *
 * Task 54 made snapshots registerable through `POST
 * /api/v1/research/snapshots`; a snapshot that is only registered when somebody
 * remembers to call the API is a snapshot that will be missing on the day an
 * as-of validation matters. This module arms a timer that, once per day after
 * the configured local cut-off, calls the injected `runSnapshot` runner with the
 * local trading date.
 *
 * Deliberate properties (mirroring the probe scheduler's operational contract,
 * but with no dependency on it — the two modules are independent and either can
 * run without the other):
 *
 * - **One registration per local day**: `lastRunDate` lives in memory only. A
 *   process restart forgets it, which is safe because snapshot registration is
 *   idempotent per `(asOf, universeHash)` — an extra run returns `existing`, not
 *   a duplicate row.
 * - **Retry on failure**: `lastRunDate` is set only after the runner resolves.
 *   A failed attempt stays eligible, so the next check (default: 10 minutes
 *   later) retries; the process never crashes because a vendor or the SQLite
 *   writer was briefly unavailable.
 * - **Time-zone aware**: "15:45" is wall-clock time in `timezone` (default
 *   `Asia/Shanghai`), not in the server's local zone. The comparison is done on
 *   the IANA zone's own calendar date and minute-of-day.
 * - **Never keeps the process alive**: the interval timer is `unref()`'d, so an
 *   API that is otherwise idle can still shut down.
 * - **No overlapping runs**: a check that lands while the previous registration
 *   is still in flight is skipped and logged.
 * - **Off by default**: `apps/api/src/index.ts` only builds one when
 *   `SNAPSHOT_SCHEDULE=1`; see `docs/operations/daily-snapshot-ops.md`.
 */

/** Check cadence: ten minutes is fine-grained enough for a 15:45 cut-off. */
export const DEFAULT_CHECK_INTERVAL_MS = 10 * 60_000;

/** Local cut-off, after the A-share close plus ingest buffering. */
export const DEFAULT_SNAPSHOT_AT = "15:45";

/** Snapshot days are trading days in Beijing; keep this and the CLI in sync. */
export const DEFAULT_SNAPSHOT_TIMEZONE = "Asia/Shanghai";

/** What a registration run reports back; the scheduler logs exactly these fields. */
export interface SnapshotRunResult {
  /** Trading day the run registered (`YYYY-MM-DD`). */
  asOf: string;
  /** True when this run inserted the row, false when it deduplicated. */
  created: boolean;
  /** Instruments frozen into the snapshot's universe. */
  symbolsCount: number;
  /** Daily bars held for that universe at or before `asOf`. */
  barCount: number;
  /** Content hash of the frozen universe (for ledger cross-checks). */
  universeHash?: string;
}

/** Runner seam: freeze the universe for one trading day. */
export type SnapshotRunner = (asOf: string) => Promise<SnapshotRunResult>;

/**
 * Minimal structured logger surface (pino's `Logger` satisfies it).
 *
 * Kept structural, like the probe scheduler's, so tests can pass a plain
 * recorder and routes can pass `c.get("logger")`.
 */
export interface SnapshotSchedulerLogger {
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
}

export interface SnapshotSchedulerOptions {
  /** Milliseconds between checks; defaults to 10 minutes. */
  checkIntervalMs?: number;
  /**
   * Local cut-off: `"HH:MM"` wall-clock in `timezone`, or minutes since local
   * midnight (`15:45` ⇒ `945`). Defaults to `15:45`.
   */
  targetHourLocal?: string | number;
  /** IANA time zone the cut-off is interpreted in; defaults to `Asia/Shanghai`. */
  timezone?: string;
  /** Registration itself; the API wires it to `resolveUniverse` + `createSnapshot`. */
  runSnapshot: SnapshotRunner;
  logger: SnapshotSchedulerLogger;
  /** Injectable clock; defaults to `Date.now`. */
  now?: () => number;
}

export interface SnapshotScheduler {
  /** Arm the interval and return the stop function. */
  start(): () => void;
  /** Disarm the timer; an in-flight registration finishes but nothing is rescheduled. */
  stop(): void;
  /** True between `start()` and `stop()`. */
  readonly running: boolean;
  readonly checkIntervalMs: number;
  /** Normalised `"HH:MM"` cut-off (local wall-clock). */
  readonly targetHourLocal: string;
  readonly timezone: string;
  /** Local trading day (`YYYY-MM-DD`) of the last successful run, if any. */
  readonly lastRunDate: string | null;
}

/**
 * Parse a configured cut-off into minutes since local midnight.
 *
 * Returns `null` (never throws) so environment wiring can log one clear warning
 * and fall back to the default instead of failing the whole API boot because of
 * a typo in `SNAPSHOT_AT`.
 */
export function parseSnapshotAt(value: string | number): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value < 24 * 60 ? value : null;
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function formatLocalMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

interface LocalClock {
  /** Calendar date in the scheduler's zone, `YYYY-MM-DD`. */
  dateKey: string;
  /** Wall-clock minutes since midnight in that zone. */
  minutesOfDay: number;
}

/** Resolve this instant's wall clock in the scheduler's zone. */
function localClock(nowMs: number, formatter: Intl.DateTimeFormat): LocalClock {
  const parts = formatter.formatToParts(new Date(nowMs));
  const read = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  const year = read("year");
  const month = read("month");
  const day = read("day");
  const hour = Number(read("hour"));
  const minute = Number(read("minute"));
  return {
    dateKey: `${year}-${month}-${day}`,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Create a daily snapshot scheduler. Nothing runs until `start()` is called,
 * and `start()` returns its own `stop()` for the shutdown path.
 */
export function createSnapshotScheduler(options: SnapshotSchedulerOptions): SnapshotScheduler {
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  if (!Number.isFinite(checkIntervalMs) || checkIntervalMs <= 0) {
    throw new RangeError(
      `snapshot scheduler checkIntervalMs must be a positive number of milliseconds, got ${String(checkIntervalMs)}`,
    );
  }

  const parsedTarget = parseSnapshotAt(options.targetHourLocal ?? DEFAULT_SNAPSHOT_AT);
  if (parsedTarget === null) {
    throw new RangeError(
      `snapshot scheduler targetHourLocal must be "HH:MM" or minutes since local midnight (0-1439), got ${JSON.stringify(options.targetHourLocal ?? DEFAULT_SNAPSHOT_AT)}`,
    );
  }
  const targetMinutes: number = parsedTarget;
  const targetHourLocal = formatLocalMinutes(targetMinutes);

  const timezone = options.timezone ?? DEFAULT_SNAPSHOT_TIMEZONE;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch (error) {
    throw new RangeError(
      `snapshot scheduler timezone ${JSON.stringify(timezone)} is not a valid IANA time zone: ${(error as Error).message}`,
    );
  }

  const { logger, runSnapshot } = options;
  const now = options.now ?? Date.now;

  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let inFlight = false;
  let lastRunDate: string | null = null;

  function clearTimer(): void {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  }

  /**
   * One registration attempt. Failures are swallowed here (logged, not thrown):
   * they must never become an unhandled rejection, and leaving `lastRunDate`
   * untouched is what makes the next check retry the same day.
   */
  async function execute(local: LocalClock): Promise<void> {
    const startedAt = now();
    const asOf = local.dateKey;
    inFlight = true;
    try {
      const result = await runSnapshot(asOf);
      lastRunDate = local.dateKey;
      logger.info(
        {
          asOf: result.asOf || asOf,
          created: result.created,
          symbolsCount: result.symbolsCount,
          barCount: result.barCount,
          universeHash: result.universeHash ?? null,
          elapsedMs: Math.max(0, now() - startedAt),
          targetLocal: targetHourLocal,
          timezone,
        },
        "daily snapshot registered",
      );
    } catch (error) {
      logger.error(
        {
          err: error,
          asOf,
          elapsedMs: Math.max(0, now() - startedAt),
          nextCheckInMs: checkIntervalMs,
          targetLocal: targetHourLocal,
          timezone,
        },
        "daily snapshot failed; the next check will retry",
      );
    } finally {
      inFlight = false;
    }
  }

  function tick(): void {
    if (!started) return;
    const local = localClock(now(), formatter);
    if (local.minutesOfDay < targetMinutes) return;
    if (lastRunDate === local.dateKey) return;
    if (inFlight) {
      logger.warn(
        {
          asOf: local.dateKey,
          targetLocal: targetHourLocal,
          checkIntervalMs,
        },
        "daily snapshot scheduler skipped a check: the previous registration is still running",
      );
      return;
    }
    // `execute` handles its own failures; this promise can never reject.
    void execute(local);
  }

  function stop(): void {
    if (!started) {
      clearTimer();
      return;
    }
    started = false;
    clearTimer();
    logger.info({ lastRunDate, targetLocal: targetHourLocal }, "daily snapshot scheduler stopped");
  }

  return {
    checkIntervalMs,
    targetHourLocal,
    timezone,
    get running() {
      return started;
    },
    get lastRunDate() {
      return lastRunDate;
    },
    start() {
      if (started) {
        logger.warn(
          { checkIntervalMs },
          "daily snapshot scheduler already started; keeping the timer",
        );
        return stop;
      }
      started = true;
      const handle = setInterval(tick, checkIntervalMs);
      // The scheduler must never be the reason a shutting-down process stays
      // alive, so the timer does not hold a ref to the event loop.
      handle.unref();
      timer = handle;
      const local = localClock(now(), formatter);
      logger.info(
        {
          checkIntervalMs,
          targetLocal: targetHourLocal,
          timezone,
          nowLocal: `${local.dateKey} ${formatLocalMinutes(local.minutesOfDay)}`,
          firstCheckInMs: checkIntervalMs,
        },
        "daily snapshot scheduler started",
      );
      return stop;
    },
    stop,
  };
}
