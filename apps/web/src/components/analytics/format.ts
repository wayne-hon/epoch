import type { BadgeProps } from "@epoch/ui";
import type { TranslationKey } from "@/lib/i18n";
import type { AlphaDecayReport } from "@/lib/queries";

/**
 * Pure presentation helpers for the analytics page (`/analytics`).
 *
 * The rules encoded here are the API's honesty rules, not cosmetic choices:
 *
 * - **`unavailable` is a state, not a zero.** Status maps onto a neutral badge;
 *   a number that cannot be computed stays an em dash.
 * - **Approximate is labelled approximate.** The attribution method is
 *   `approximate: true`; the caveats and the warning banner are driven from that
 *   flag, never assumed away.
 * - **Residual/consistent are a reconciliation, not an effect.** `null` means
 *   "cannot reconcile" (missing weight or price), which is different from
 *   "inconsistent".
 * - **Alpha decay escalates.** `ok` → `decay` → `halt`, mirrored by the
 *   suggested action (`keep` / `deweight` / `downgrade`).
 */

/** Badge variants the analytics page maps statuses onto. */
export type AnalyticsTone = NonNullable<BadgeProps["variant"]>;

/* -------------------------------------------------------------------------- */
/* Status → tone / copy                                                       */
/* -------------------------------------------------------------------------- */

/** Attribution envelope status: `ok` is available, `unavailable` is neutral. */
export function attributionStatusTone(status: "ok" | "unavailable"): AnalyticsTone {
  return status === "ok" ? "up" : "outline";
}

/** Copy for the attribution envelope status. */
export function attributionStatusKey(status: "ok" | "unavailable"): TranslationKey {
  return status === "ok"
    ? "analytics.attribution.status.ok"
    : "analytics.attribution.status.unavailable";
}

/** Tone of the Alpha-decay verdict: healthy is `up`, decay/halt are hard. */
export function decayTone(status: AlphaDecayReport["decayStatus"]): AnalyticsTone {
  return status === "ok" ? "up" : "down";
}

export function decayStatusKey(status: AlphaDecayReport["decayStatus"]): TranslationKey {
  return `analytics.alpha.status.${status}`;
}

const DECAY_ACTION_TONES: Record<AlphaDecayReport["action"], AnalyticsTone> = {
  keep: "up",
  deweight: "down",
  downgrade: "down",
};

/** Tone of the suggested decay action, escalating with severity. */
export function decayActionTone(action: AlphaDecayReport["action"]): AnalyticsTone {
  return DECAY_ACTION_TONES[action];
}

export function decayActionKey(action: AlphaDecayReport["action"]): TranslationKey {
  return `analytics.alpha.action.${action}`;
}

/* -------------------------------------------------------------------------- */
/* Approximation + reconciliation                                             */
/* -------------------------------------------------------------------------- */

/**
 * Two badges on the attribution card: is this decomposition approximate (it
 * always is) and does it reconcile with the NAV move.
 *
 * `consistent === null` means "cannot reconcile" (a weight or a price was
 * missing), which is deliberately distinct from `false` ("reconciled, but far
 * off"): only the latter is a data-quality warning.
 */
export function residualKey(consistent: boolean | null): TranslationKey {
  if (consistent === null) return "analytics.attribution.consistentUnknown";
  return consistent ? "analytics.attribution.consistent" : "analytics.attribution.inconsistent";
}

export function residualTone(consistent: boolean | null): AnalyticsTone {
  if (consistent === null) return "outline";
  return consistent ? "up" : "down";
}

/* -------------------------------------------------------------------------- */
/* Effect bars                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Width (0..100) of one effect bar, scaled by the largest absolute effect.
 *
 * The three effects share one scale so their bars are comparable; when all are
 * zero (or the values are unusable) every bar is zero-width instead of dividing
 * by zero. Never returns NaN, so it is safe as an inline style.
 */
export function effectBarPct(value: number, values: readonly number[]): number {
  if (!Number.isFinite(value)) return 0;
  const magnitudes = values
    .filter((entry) => Number.isFinite(entry))
    .map((entry) => Math.abs(entry));
  if (magnitudes.length === 0) return 0;
  const max = Math.max(...magnitudes);
  if (max === 0) return 0;
  return Math.min(100, Math.round((Math.abs(value) / max) * 100));
}

/** Sum of the three effects: the decomposition's own total for the window. */
export function effectsTotal(effects: {
  allocation: number;
  selection: number;
  interaction: number;
}): number {
  return effects.allocation + effects.selection + effects.interaction;
}

/* -------------------------------------------------------------------------- */
/* Error classification                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Classifies an analytics read failure into the copy the card shows.
 *
 * 401 → sign in, 404 → the account does not exist, 400 → the query was refused,
 * anything else (including a network error, status `null`) → generic retry.
 * Both endpoints share the envelope but fail independently, so each card uses
 * this same mapping.
 */
export function analyticsErrorKey(status: number | null): TranslationKey {
  if (status === 401) return "analytics.error.unauthorized";
  if (status === 404) return "analytics.error.notFound";
  if (status === 400) return "analytics.error.invalid";
  return "analytics.error.generic";
}

/* -------------------------------------------------------------------------- */
/* Formatting (decimal fractions on the wire)                                 */
/* -------------------------------------------------------------------------- */

/** Ratio (`0.123`) → `12.3%`; null/NaN stays an em dash instead of inventing 0. */
export function percentOrDash(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

/** Ratio (`0.123`) → signed `+12.3%`, for returns and effects. */
export function signedPercent(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const pct = value * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(digits)}%`;
}

/** Plain number with fixed digits; missing values stay an em dash. */
export function numberOrDash(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

/** A-share tone classes for a return: rising is red, falling is green, flat muted. */
export function pnlToneClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-down" : "text-up";
}

/** Bar fill class for an effect: same A-share convention as the text tone. */
export function effectBarClass(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "bg-border";
  return value > 0 ? "bg-down/70" : "bg-up/70";
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Mirrors the API's UUID query schema, so a malformed id never reaches the API. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}

/* -------------------------------------------------------------------------- */
/* Query options                                                              */
/* -------------------------------------------------------------------------- */

/** Index symbols shipped with the demo database; free-text entry is not needed. */
export const BENCHMARK_OPTIONS = ["000300.SH", "000001.SH", "000905.SH", "399001.SZ"] as const;

/** Attribution/window lengths the API accepts (20..250); default mirrors the API. */
export const DAYS_OPTIONS = [20, 60, 120, 250] as const;

export const DEFAULT_BENCHMARK = "000300.SH";
export const DEFAULT_DAYS = 60;

/** True when a days/window value is inside the contract's 20..250 range. */
export function isValidWindow(days: number): boolean {
  return Number.isInteger(days) && days >= 20 && days <= 250;
}
