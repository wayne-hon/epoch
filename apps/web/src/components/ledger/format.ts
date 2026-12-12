import type { Locale } from "@/lib/i18n/config";
import type { TranslationKey } from "@/lib/i18n/dictionary";
import { localeTag } from "@/lib/i18n/labels";

/**
 * Presentation helpers for the research ledger.
 *
 * Kept as pure functions so the interesting parts (hash clipping, pagination
 * arithmetic, dynamic translation keys) are unit-testable without React.
 */

/** Badge variants the ledger maps lifecycle states onto. */
export type LedgerTone = "neutral" | "up" | "down" | "accent" | "outline";

const STRATEGY_STATES = ["draft", "probation", "active", "weighted", "retired"] as const;
const GRAVEYARD_REASONS = ["data", "logic", "cost", "luck"] as const;

export type LedgerStrategyState = (typeof STRATEGY_STATES)[number];
export type LedgerGraveyardReason = (typeof GRAVEYARD_REASONS)[number];

const STRATEGY_STATE_KEYS = {
  draft: "ledger.strategy.state.draft",
  probation: "ledger.strategy.state.probation",
  active: "ledger.strategy.state.active",
  weighted: "ledger.strategy.state.weighted",
  retired: "ledger.strategy.state.retired",
} as const satisfies Record<LedgerStrategyState, TranslationKey>;

const STRATEGY_STATE_TONES: Record<LedgerStrategyState, LedgerTone> = {
  draft: "outline",
  probation: "accent",
  active: "up",
  weighted: "accent",
  retired: "down",
};

const GRAVEYARD_REASON_KEYS = {
  data: "ledger.strategy.reason.data",
  logic: "ledger.strategy.reason.logic",
  cost: "ledger.strategy.reason.cost",
  luck: "ledger.strategy.reason.luck",
} as const satisfies Record<LedgerGraveyardReason, TranslationKey>;

export function isStrategyState(value: string): value is LedgerStrategyState {
  return (STRATEGY_STATES as readonly string[]).includes(value);
}

export function isGraveyardReason(value: string): value is LedgerGraveyardReason {
  return (GRAVEYARD_REASONS as readonly string[]).includes(value);
}

/** Translation key for a lifecycle state; unknown states fall back to a label. */
export function strategyStateKey(state: string): TranslationKey {
  return isStrategyState(state) ? STRATEGY_STATE_KEYS[state] : "ledger.strategy.card.state";
}

/** Badge tone for a lifecycle state; unknown states stay neutral. */
export function strategyStateTone(state: string): LedgerTone {
  return isStrategyState(state) ? STRATEGY_STATE_TONES[state] : "neutral";
}

/** Translation key for a graveyard cause; unknown causes fall back to a label. */
export function graveyardReasonKey(reason: string): TranslationKey {
  return isGraveyardReason(reason)
    ? GRAVEYARD_REASON_KEYS[reason]
    : "ledger.strategy.graveyard.columns.reasonCode";
}

/**
 * Shortens a 64-char sha256 for display. The full hash stays available through
 * the copy button / `title`, so the clipped form is a label and never evidence.
 */
export function shortHash(hash: string, length = 8): string {
  const clean = hash.trim();
  return clean.length <= length ? clean : clean.slice(0, length);
}

/** Clips a nullable id (uuid, runId, strategyId) for a dense table cell. */
export function shortId(id: string | null | undefined, length = 8): string {
  if (!id) return "";
  return shortHash(id, length);
}

/**
 * Trims a free-text query input into an optional API parameter.
 *
 * The API caps `entity` at 80 chars; anything longer is a typo, so the value is
 * clipped before it can turn into a 400.
 */
export function trimmedParam(raw: string, maxLength: number): string | undefined {
  const clean = raw.trim();
  if (!clean) return undefined;
  return clean.slice(0, maxLength);
}

/** Audit `entity` filter value (API contract caps it at 80 chars). */
export function entityFilterParam(raw: string): string | undefined {
  return trimmedParam(raw, 80);
}

/** Zero-based page index to the API's `offset`. */
export function pageOffset(page: number, pageSize: number): number {
  const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 0;
  const safeSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 0;
  return safePage * safeSize;
}

/**
 * Whether a full page implies another one. The list contracts return only
 * `entries` (no total), so a short page is the only reliable end signal.
 */
export function hasNextPage(entryCount: number, pageSize: number): boolean {
  return pageSize > 0 && entryCount >= pageSize;
}

/** Pretty-prints registry config / audit payload for a `<pre>` block. */
export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    // Circular or otherwise unserialisable JSON columns should not blank a row.
    return "null";
  }
}

/**
 * Locale-aware timestamp. Registry/audit rows carry ISO strings with offsets;
 * an unparseable value is returned verbatim instead of throwing in render.
 */
export function formatTimestamp(value: string, locale: Locale): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(localeTag(locale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}
