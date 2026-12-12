/**
 * SQLITE_BUSY handling shared by every SQLite writer in the monorepo.
 *
 * The dev API holds `.data/epoch.sqlite` open while CLI jobs (ingest, backfill,
 * snapshot, packs) write to the same file. WAL mode allows one writer at a time,
 * so a `SQLITE_BUSY`/`SQLITE_LOCKED` is a *transient* condition: retry with
 * backoff rather than failing the job or losing a symbol.
 *
 * Before this module existed, three copies of this logic had already drifted
 * (two different regexes, three different retry schedules). Keep one.
 */

/** SQLite's "locked" family. Covers `SQLITE_BUSY`, `SQLITE_LOCKED` and the
 *  "database is locked" / "database table is locked" message forms. */
const BUSY_MESSAGE = /SQLITE_BUSY|SQLITE_LOCKED|database (table )?is locked/i;

/** `node:sqlite` surfaces the extended result code on some error shapes. */
const BUSY_ERRCODES = new Set([5, 6]);

export interface BusyRetryOptions {
  /** Total attempts including the first one. Default 5. */
  attempts?: number;
  /** Base delay; attempt n waits `delayMs * n`. Default 150ms. */
  delayMs?: number;
  /** Sleep injector for tests. Default `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** Called before each retry with the attempt number and the delay. */
  onRetry?: (attempt: number, delayMs: number) => void;
}

export const BUSY_RETRY_DEFAULTS: Required<Omit<BusyRetryOptions, "sleep" | "onRetry">> = {
  attempts: 5,
  delayMs: 150,
};

const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** True for SQLite's "database is locked" family of errors. */
export function isBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  if (typeof errcode === "number" && BUSY_ERRCODES.has(errcode)) return true;
  return typeof message === "string" && BUSY_MESSAGE.test(message);
}

/**
 * Runs `operation`, retrying only on SQLITE_BUSY/LOCKED with linear backoff.
 * Any other error propagates immediately; so does a busy error once the
 * attempts are exhausted.
 */
export async function withBusyRetry<T>(
  operation: () => Promise<T>,
  options: BusyRetryOptions | ((line: string) => void) = {},
): Promise<T> {
  // Scripts historically passed a logger as the second argument. Accept that
  // shape so call sites did not have to change when the copies were merged.
  const resolved: BusyRetryOptions =
    typeof options === "function"
      ? {
          onRetry: (attempt, delay) =>
            options(`SQLITE_BUSY while writing; retrying in ${delay}ms (attempt ${attempt})`),
        }
      : options;
  const attempts = resolved.attempts ?? BUSY_RETRY_DEFAULTS.attempts;
  const delayMs = resolved.delayMs ?? BUSY_RETRY_DEFAULTS.delayMs;
  const sleep = resolved.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !isBusyError(error)) throw error;
      const delay = delayMs * attempt;
      resolved.onRetry?.(attempt, delay);
      await sleep(delay);
    }
  }
}
