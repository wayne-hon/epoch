/**
 * Pure helpers behind the optional as-of pin on the validation form.
 *
 * The API's `asOf` is a **calendar date** (`YYYY-MM-DD`), not an instant: it
 * means "the close of that trading day". Keeping the parsing/validation here
 * (instead of inline in the component) makes the two failure modes — malformed
 * date and future date — unit-testable without a DOM.
 */

/** Wire format the API accepts for `asOf` (`z.iso.date()`). */
export const AS_OF_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type AsOfIssue = "format" | "future";

export type ParsedAsOf = { ok: true; value: string | undefined } | { ok: false; issue: AsOfIssue };

/** Calendar day in the browser's own time zone, `YYYY-MM-DD`. */
export function todayIso(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Validates the raw date-input value.
 *
 * - empty/whitespace is valid and means "latest stored history" (`undefined`),
 *   so the request stays identical to the pre-as-of behaviour;
 * - impossible calendar dates (`2026-02-30`) are rejected as `format`;
 * - a future day is rejected as `future`: no snapshot can exist for a day whose
 *   close has not happened yet, and the API would answer 422.
 */
export function parseAsOf(raw: string, today: string = todayIso()): ParsedAsOf {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };
  if (!AS_OF_PATTERN.test(trimmed)) return { ok: false, issue: "format" };

  const [yearPart = "", monthPart = "", dayPart = ""] = trimmed.split("-");
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  const probe = new Date(Date.UTC(year, month - 1, day));
  const calendarValid =
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day;
  if (!calendarValid) return { ok: false, issue: "format" };

  if (trimmed > today) return { ok: false, issue: "future" };
  return { ok: true, value: trimmed };
}

/**
 * The API pins an as-of run to the **UTC end of the snapshot day**
 * (`2026-12-04T23:59:59.999Z`). Formatting that instant with a local time zone
 * would print the next calendar day east of UTC — contradicting the snapshot
 * day and the bars that were actually read. Such a value is therefore reduced
 * to the UTC day it pins; anything else returns `null` so the caller can fall
 * back to its normal instant formatting.
 */
export function asOfCutoffDay(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T23:59:59(?:\.\d+)?Z$/.exec(value.trim());
  return match?.[1] ?? null;
}

/**
 * Short form of a sha256 for display next to the full value (`title` keeps the
 * complete hash). Two runs are comparable by eye without 64 hex characters.
 */
export function shortHash(hash: string, length = 12): string {
  const trimmed = hash.trim();
  if (trimmed.length <= length) return trimmed;
  return `${trimmed.slice(0, length)}…`;
}
