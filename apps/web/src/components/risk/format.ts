import type { BadgeProps } from "@epoch/ui";
import type { TranslationKey } from "@/lib/i18n";
import type { RiskAction, RiskCheckResult, RiskViolation } from "@/lib/queries";

/**
 * Pure presentation helpers for the risk page (`/risk`).
 *
 * The rules are encoded once here so the cards cannot drift:
 *
 * - **The kill switch is a hard stop.** `frozen` paints with the `down` tone
 *   (a stop, not a trend), `armed` with `up`; the badge copy comes from the
 *   same flag, so state and wording can never disagree.
 * - **A violation is not an error page.** Each violation keeps the API's own
 *   message (which contains the measured value and the limit) and gains a
 *   translated short label; an unknown code falls back to the raw message.
 * - **Circuit-breaker actions escalate.** `stop-new` is a soft gate, `halve`
 *   and `liquidate` are hard ones, so their tones are distinct.
 *
 * Every ratio on the wire is a decimal fraction (`0.05` = 5%); the form parses
 * human percentages here so the conversion lives in one tested place.
 */

/** Badge variants the risk page maps statuses onto. */
export type RiskTone = NonNullable<BadgeProps["variant"]>;

/* -------------------------------------------------------------------------- */
/* Kill switch                                                                */
/* -------------------------------------------------------------------------- */

/** Tone of the kill-switch badge: frozen is a stop, armed is normal operation. */
export function killSwitchTone(frozen: boolean): RiskTone {
  return frozen ? "down" : "up";
}

/** Badge copy of the kill switch, mirroring `killSwitchTone`'s flag. */
export function killSwitchKey(frozen: boolean): TranslationKey {
  return frozen ? "risk.killSwitch.frozen" : "risk.killSwitch.armed";
}

/**
 * Classification of a freeze/reset failure.
 *
 * 401 → sign in, 403 → the account has no approver role, 400 → the reason was
 * refused; anything else (including a network error, status `null`) is a
 * generic retry. Keeping the mapping here keeps the card free of status
 * branching and makes the copy testable.
 */
export function killSwitchErrorKey(status: number | null): TranslationKey {
  if (status === 401) return "risk.killSwitch.needSignIn";
  if (status === 403) return "risk.killSwitch.needApprover";
  if (status === 400) return "risk.killSwitch.invalid";
  return "risk.killSwitch.generic";
}

/* -------------------------------------------------------------------------- */
/* Check result                                                               */
/* -------------------------------------------------------------------------- */

const VIOLATION_KEYS: Record<RiskViolation["code"], TranslationKey> = {
  "invalid-input": "risk.check.violation.invalidInput",
  "single-name-limit": "risk.check.violation.singleName",
  "sector-limit": "risk.check.violation.sector",
  "net-exposure-limit": "risk.check.violation.netExposure",
};

/**
 * Short translated label for a violation code.
 *
 * `null` for a code this build does not know: the card then shows the API's own
 * message instead of hiding the violation behind a wrong label.
 */
export function violationKey(code: string): TranslationKey | null {
  return VIOLATION_KEYS[code as RiskViolation["code"]] ?? null;
}

/** A malformed input is a neutral "cannot judge", not a breach of a limit. */
export function violationTone(code: RiskViolation["code"]): RiskTone {
  return code === "invalid-input" ? "outline" : "down";
}

const ACTION_KEYS: Record<RiskAction, TranslationKey> = {
  "stop-new": "risk.check.action.stopNew",
  halve: "risk.check.action.halve",
  liquidate: "risk.check.action.liquidate",
};

export function actionKey(action: RiskAction): TranslationKey {
  return ACTION_KEYS[action];
}

/** Escalation tone: `stop-new` soft, `halve`/`liquidate` hard stops. */
export function actionTone(action: RiskAction): RiskTone {
  return action === "stop-new" ? "outline" : "down";
}

/**
 * Overall verdict tone of a check: a clean result is `up`, anything with a
 * violation or a breaker action is `down`. `halted` cannot be `ok` (the API
 * folds it into `ok`), so this never needs a third branch.
 */
export function checkTone(result: Pick<RiskCheckResult, "ok">): RiskTone {
  return result.ok ? "up" : "down";
}

/**
 * The measured value and limit of a violation, when both were reported.
 *
 * Both are fractions of NAV; `null` when either is missing (an `invalid-input`
 * violation carries no threshold), so the card does not print a fake "0%".
 */
export function violationMeasures(
  violation: RiskViolation,
): { value: number; limit: number } | null {
  if (violation.value == null || violation.limit == null) return null;
  return { value: violation.value, limit: violation.limit };
}

/* -------------------------------------------------------------------------- */
/* Limits + number formatting                                                 */
/* -------------------------------------------------------------------------- */

/** Ratio (`0.05`) → `5%`; trailing zeros are dropped so limits read cleanly. */
export function ratioPercentText(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const pct = Number((value * 100).toFixed(digits));
  return `${pct}%`;
}

/** Absolute cap: `0.2` → `±20%`. */
export function absCapText(value: number | null | undefined, digits = 2): string {
  const text = ratioPercentText(value, digits);
  return text === "—" ? text : `±${text}`;
}

/**
 * Float tolerance as a readable number. The API's default is `1e-9`, which must
 * not be rendered as "0%"; ordinary values fall back to a plain decimal.
 */
export function toleranceText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value !== 0 && Math.abs(value) < 1e-4) return value.toExponential(0);
  return String(Number(value.toPrecision(4)));
}

/** Ratio (`0.123`) → `12.3%`; null/NaN stays an em dash instead of inventing 0. */
export function percentOrDash(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

/* -------------------------------------------------------------------------- */
/* Form parsing                                                               */
/* -------------------------------------------------------------------------- */

/** Outcome of parsing one percentage field: empty is "not provided", not zero. */
export type ParsedPercent =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "value"; value: number };

/**
 * Parses a human percentage (`5` → `0.05`) for the check form.
 *
 * An empty field is deliberately distinct from an invalid one: the API treats
 * an absent `sectorExposure`/`drawdownPct` as "aggregate from positions" /
 * "0", so the form must not send 0 for a field the operator left blank.
 */
export function parsePercent(raw: string): ParsedPercent {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric)) return { kind: "invalid" };
  return { kind: "value", value: numeric / 100 };
}

/** Parses a required positive number; `null` means empty/invalid/≤ 0. */
export function parsePositive(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric;
}
