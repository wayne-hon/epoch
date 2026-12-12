import type { DailyReviewFields, InstrumentSummary } from "@epoch/core";

/**
 * Daily pre-market / post-market workflow seam.
 *
 * The pre-market half derives from the two shared query factories
 * (`overviewQuery` and `instrumentsQuery`); this module never fetches on its
 * own. The post-market review is persisted server-side by
 * `PUT /api/v1/daily/reviews` (see `lib/queries.ts`), so `localStorage` is only
 * a *draft* fallback for signed-out visitors — hence the explicit `.draft.`
 * segment in the key. The date-key and draft helpers are pure and unit-tested
 * in `daily.test.ts`.
 */

/**
 * Draft key prefix. It is intentionally not the record key: the server owns the
 * record, and a leftover draft is a hint that a save never reached it.
 */
export const DAILY_REVIEW_DRAFT_PREFIX = "epoch.daily.review.draft.";

/** The localStorage fallback for one day, strictly a draft. */
export function reviewDraftKey(date: string): string {
  return `${DAILY_REVIEW_DRAFT_PREFIX}${date}`;
}

/** Local calendar date as `YYYY-MM-DD`; never UTC, so an evening review lands on today. */
export function todayDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Parses a `YYYY-MM-DD` key in the local calendar; rejects rolled-over dates such as `02-30`. */
export function parseDateKey(date: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const [, yearText, monthText, dayText] = match;
  if (!yearText || !monthText || !dayText) return null;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const parsed = new Date(year, month - 1, day);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

/** Steps a date key by whole days in the local calendar (previous / next day). */
export function shiftDateKey(date: string, days: number): string {
  const parsed = parseDateKey(date);
  if (!parsed || !Number.isInteger(days)) return date;
  parsed.setDate(parsed.getDate() + days);
  return todayDateKey(parsed);
}

export function emptyReviewFields(): DailyReviewFields {
  return { hits: "", misses: "", deviation: "", constraints: "" };
}

export function hasReviewContent(fields: DailyReviewFields): boolean {
  return (
    fields.hits.trim().length > 0 ||
    fields.misses.trim().length > 0 ||
    fields.deviation.trim().length > 0 ||
    fields.constraints.trim().length > 0
  );
}

/** Stable field order, so a "dirty" comparison never fires on key order alone. */
export function serializeReviewFields(fields: DailyReviewFields): string {
  return JSON.stringify([fields.hits, fields.misses, fields.deviation, fields.constraints]);
}

export interface DailyReviewDraft {
  fields: DailyReviewFields;
  /** ISO timestamp of the last local write; shown in the form's status line. */
  updatedAt: string;
}

export function serializeReviewDraft(
  fields: DailyReviewFields,
  updatedAt: string = new Date().toISOString(),
): string {
  return JSON.stringify({ ...fields, updatedAt });
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/** Defensive parse: hand-edited or truncated JSON must behave like "no draft". */
export function parseReviewDraft(raw: string | null): DailyReviewDraft | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const fields: DailyReviewFields = {
      hits: readString(record, "hits"),
      misses: readString(record, "misses"),
      deviation: readString(record, "deviation"),
      constraints: readString(record, "constraints"),
    };
    if (!hasReviewContent(fields)) return null;
    const updatedAt = record.updatedAt;
    return { fields, updatedAt: typeof updatedAt === "string" ? updatedAt : "" };
  } catch {
    return null;
  }
}

export function loadReviewDraft(date: string): DailyReviewDraft | null {
  if (typeof window === "undefined") return null;
  try {
    return parseReviewDraft(window.localStorage.getItem(reviewDraftKey(date)));
  } catch {
    // Storage can be blocked (private mode, policy); the form still works in memory.
    return null;
  }
}

/** Writes the draft and returns it. Blank content removes the key instead of persisting emptiness. */
export function saveReviewDraft(date: string, fields: DailyReviewFields): DailyReviewDraft | null {
  if (!hasReviewContent(fields)) {
    clearReviewDraft(date);
    return null;
  }
  const draft: DailyReviewDraft = { fields, updatedAt: new Date().toISOString() };
  if (typeof window === "undefined") return draft;
  try {
    window.localStorage.setItem(
      reviewDraftKey(date),
      serializeReviewDraft(fields, draft.updatedAt),
    );
  } catch {
    // Quota or privacy-mode failures must not block typing.
  }
  return draft;
}

export function clearReviewDraft(date: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(reviewDraftKey(date));
  } catch {
    // Removing a blocked key is a no-op for the user.
  }
}

export interface UniverseScan {
  tracked: number;
  advancing: number;
  declining: number;
  flat: number;
  medianChange: number;
  totalTurnover: number;
}

/** Recomputed breadth over the full instrument pool, to cross-check `overview.breadth`. */
export function deriveUniverseScan(instruments: readonly InstrumentSummary[]): UniverseScan {
  const changes = instruments.map((instrument) => instrument.quote.changePercent);
  let advancing = 0;
  let declining = 0;
  let flat = 0;
  let totalTurnover = 0;
  for (const instrument of instruments) {
    if (instrument.quote.changePercent > 0.0001) advancing += 1;
    else if (instrument.quote.changePercent < -0.0001) declining += 1;
    else flat += 1;
    totalTurnover += instrument.quote.price * instrument.quote.volume;
  }
  return {
    tracked: instruments.length,
    advancing,
    declining,
    flat,
    medianChange: median(changes),
    totalTurnover,
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[middle - 1] ?? upper;
  return (lower + upper) / 2;
}

export interface TriggerRow {
  instrument: InstrumentSummary;
  /** Break above today's high: the "is this move real?" level. */
  up: number;
  /** Break below today's low: the "did the thesis break?" level. */
  down: number;
}

/**
 * A-share colour convention: red means up, green means down.
 *
 * The design tokens were authored with the western mapping (`text-up` is the
 * green token), so the classes are intentionally swapped here — same rule as
 * `lib/workbench.ts#changeToneClass`.
 */
export function dailyToneClass(change: number): string {
  if (change > 0.0001) return "text-down";
  if (change < -0.0001) return "text-up";
  return "text-muted";
}

/**
 * Derives watchlist trigger levels from today's range. This is explicitly a
 * proxy: the quote contract carries no ATR, prior swing points or volume
 * profile, so the checklist labels it as derived rather than pretending it is
 * a real setup level.
 */
export function deriveTriggers(instruments: readonly InstrumentSummary[]): TriggerRow[] {
  return instruments.map((instrument) => ({
    instrument,
    up: instrument.quote.dayHigh,
    down: instrument.quote.dayLow,
  }));
}
