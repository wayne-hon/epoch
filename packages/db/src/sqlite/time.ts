/**
 * Timestamp helpers for the repository layer.
 *
 * SQLite stores timestamps as UTC epoch milliseconds (`integer({ mode:
 * "timestamp_ms" })`), so drizzle returns `Date` objects. The repository
 * contracts still expose ISO strings (`@epoch/core` schemas use ISO datetimes),
 * which keeps the HTTP payloads and apps/api untouched. Conversions live here
 * so no `new Date(...)` formatting leaks into query code.
 */

/** Converts a drizzle `Date`, an epoch-ms number or an ISO string to ISO-8601. */
export function toIsoString(value: Date | number | string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number") return new Date(value).toISOString();
  return new Date(value).toISOString();
}

/** Same as {@link toIsoString} but keeps `null`/`undefined` as `null`. */
export function toIsoStringOrNull(value: Date | number | string | null | undefined): string | null {
  return value == null ? null : toIsoString(value);
}

/** Converts an optional ISO string back to the `Date` drizzle expects. */
export function toDateOrNull(value: string | null | undefined): Date | null {
  return value == null ? null : new Date(value);
}

/**
 * `YYYY-MM-DD` calendar key of a date, in UTC.
 *
 * The ingest/backfill scripts each carried a private copy of this. Daily bars
 * are keyed by UTC calendar day (`ts` is midnight UTC), so the key must be taken
 * in UTC — a local-time formatter shifts the day for UTC+8 users.
 */
export function toIsoDateKey(value: Date | number | string): string {
  return toIsoString(value).slice(0, 10);
}

/** Resolves `sleep` for scripts, injectable so tests never actually wait. */
export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
