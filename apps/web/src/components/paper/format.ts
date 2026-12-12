import { formatPrice } from "@epoch/core";
import type { BadgeProps } from "@epoch/ui";
import type { TranslationKey } from "@/lib/i18n";
import type { PaperFill, PaperGateResult } from "@/lib/queries";

/**
 * Pure presentation helpers for the GATE 02/03 paper page.
 *
 * Two conventions are encoded once here so the page cannot drift:
 *
 * - **A-share colour swap.** The design tokens are named after the Western
 *   convention (`up` is green, `down` is red), so a positive return paints with
 *   `text-down` (red) and a negative one with `text-up` (green). This mirrors
 *   `components/symbol/tone.ts`; the paper page keeps its own copy so the
 *   helpers stay unit-testable without pulling in chart modules.
 * - **`pending` is not a failure.** It maps to the neutral `outline` badge and
 *   is translated as 「证据不足」.
 */

export type PaperGateMode = PaperGateResult["gate"];
export type PaperGateStatus = PaperGateResult["status"];
export type PaperGateCheck = PaperGateResult["checks"][number];
export type GateTone = NonNullable<BadgeProps["variant"]>;

const GATE_TONES: Record<PaperGateStatus, GateTone> = {
  passed: "up",
  failed: "down",
  pending: "outline",
};

/** Badge tone for one gate verdict: passed → up, failed → down, pending → neutral. */
export function gateTone(status: PaperGateStatus): GateTone {
  return GATE_TONES[status];
}

export function gateStatusKey(status: PaperGateStatus): TranslationKey {
  return `paper.gate.status.${status}`;
}

export function gateModeKey(mode: PaperGateMode): TranslationKey {
  return `paper.gate.${mode}`;
}

export function gateQuestionKey(mode: PaperGateMode): TranslationKey {
  return `paper.gate.question.${mode}`;
}

/**
 * A-share tone for a return: rising is red (`text-down`), falling is green
 * (`text-up`), and an exactly flat result stays muted instead of pretending to
 * be a gain.
 */
export function pnlTone(value: number): "up" | "down" | "flat" {
  return value > 0 ? "down" : value < 0 ? "up" : "flat";
}

export function pnlToneClass(value: number): string {
  return value > 0 ? "text-down" : value < 0 ? "text-up" : "text-muted";
}

/**
 * The API emits the four gate checks with fixed Chinese labels. They are data,
 * but they are also the only labels the operator sees next to a value, so they
 * are mapped onto translated copy here; an unknown label falls back to the raw
 * API string instead of disappearing.
 */
const CHECK_LABEL_KEYS: Record<string, TranslationKey> = {
  模拟盘交易日: "paper.gate.check.days",
  累计收益: "paper.gate.check.return",
  最大回撤: "paper.gate.check.drawdown",
  成交记录: "paper.gate.check.fills",
};

export function checkLabelKey(label: string): TranslationKey | null {
  return CHECK_LABEL_KEYS[label] ?? null;
}

/** Buy fills are red, sell fills are green — the A-share order-book convention. */
export function sideTone(side: PaperFill["side"]): GateTone {
  return side === "buy" ? "down" : "up";
}

export function sideKey(side: PaperFill["side"]): TranslationKey {
  return `paper.fills.side.${side}`;
}

/** Ratio (`0.123`) → `12.3%`; null/NaN stays an em dash instead of inventing 0. */
export function percentOrDash(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

/** Ratio (`0.123`) → signed `+12.3%`, for returns where the sign matters. */
export function signedPercent(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const pct = value * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(digits)}%`;
}

export function numberOrDash(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

/** CNY amount with the shared currency sign; missing values stay blank. */
export function moneyOrDash(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return formatPrice(value, "CNY");
}

/**
 * Renders one gate check value using the unit the API declared.
 *
 * `percent` is a ratio in the wire contract (`0.2` = 20%), `days`/`count` are
 * integers, `ratio` keeps two decimals. Thresholds use the same function, so a
 * value and its threshold are always printed on the same scale.
 */
export function checkValueText(value: number, unit: PaperGateCheck["unit"]): string {
  if (unit === "percent") {
    // Round before deciding the precision: `0.2 * 100` does not always land on
    // an exact integer, and "20.0%" next to a gate threshold reads worse.
    const pct = Math.round(value * 1000) / 10;
    return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1)}%`;
  }
  if (unit === "ratio") return value.toFixed(2);
  return Math.round(value).toString();
}

/** Direction of a NAV series (`up` = rising), used to pick the A-share tone. */
export function trendTone(values: number[]): "up" | "down" | "flat" {
  const points = values.filter((value) => Number.isFinite(value));
  if (points.length < 2) return "flat";
  const first = points[0] as number;
  const last = points[points.length - 1] as number;
  if (last > first) return "up";
  if (last < first) return "down";
  return "flat";
}

/** CSS class for the chart line: rising → red, falling → green, flat → muted. */
export function trendToneClass(values: number[]): string {
  const tone = trendTone(values);
  if (tone === "up") return "text-down";
  if (tone === "down") return "text-up";
  return "text-muted";
}

export interface ChartPoint {
  x: number;
  y: number;
}

/**
 * Maps a numeric series onto an SVG viewBox (`0 0 width height`) with `inset`
 * padding. y grows downward, so a higher value gets a smaller y. A flat series
 * sits on the vertical centre line instead of dividing by a zero range, and a
 * single observation is centred horizontally.
 */
export function lineCoordinates(
  values: number[],
  width = 100,
  height = 100,
  inset = 3,
): ChartPoint[] {
  const points = values.filter((value) => Number.isFinite(value));
  if (points.length === 0) return [];
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min;
  const usableWidth = Math.max(1, width - inset * 2);
  const usableHeight = Math.max(1, height - inset * 2);

  return points.map((value, index) => {
    const x = points.length === 1 ? width / 2 : inset + (index / (points.length - 1)) * usableWidth;
    const y = range === 0 ? height / 2 : height - inset - ((value - min) / range) * usableHeight;
    return { x, y };
  });
}

/** Vertical position of one value on the same scale `lineCoordinates` uses. */
export function valueToY(value: number, values: number[], height = 100, inset = 3): number | null {
  const points = values.filter((candidate) => Number.isFinite(candidate));
  if (points.length === 0 || !Number.isFinite(value)) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  if (max === min) return height / 2;
  const usableHeight = Math.max(1, height - inset * 2);
  return height - inset - ((value - min) / (max - min)) * usableHeight;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Mirrors the API's UUID param schema, so a malformed id never reaches the API. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}

/** Accepts `YYYY-MM-DD` calendar days, rejecting impossible dates like 02-30. */
export function isIsoDate(value: string): boolean {
  const trimmed = value.trim();
  if (!ISO_DATE_PATTERN.test(trimmed)) return false;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === trimmed;
}

/** Local calendar day for the date inputs (the trading day, not a UTC instant). */
export function toLocalIsoDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/* -------------------------------------------------------------------------- */
/* Portfolio snapshot presentation                                             */
/* -------------------------------------------------------------------------- */

/** One row of the portfolio weight table; `weight` is null when it was omitted. */
export interface PortfolioWeightRow {
  symbol: string;
  weight: number | null;
}

/**
 * Orders positions by target weight, largest first, and keeps the top `limit`.
 *
 * A missing or non-finite weight sorts last instead of becoming 0: "not
 * recorded" must not read as "empty position". Ties keep their input order
 * (stable), and the input array is never mutated.
 */
export function topPortfolioPositions(
  positions: ReadonlyArray<{ symbol: string; weight?: number | null }>,
  limit = 5,
): PortfolioWeightRow[] {
  const rows = positions.map((position, index) => {
    const weight = position.weight;
    return {
      symbol: position.symbol,
      weight: weight != null && Number.isFinite(weight) ? weight : null,
      index,
    };
  });
  rows.sort((left, right) => {
    if (left.weight === null && right.weight === null) return left.index - right.index;
    if (left.weight === null) return 1;
    if (right.weight === null) return -1;
    if (left.weight !== right.weight) return right.weight - left.weight;
    return left.index - right.index;
  });
  return rows
    .slice(0, Math.max(0, Math.trunc(limit)))
    .map(({ symbol, weight }) => ({ symbol, weight }));
}

/**
 * Sum of the known weights of a book (`Σweight`), or null when no position
 * carries one. Cash is the remainder (`1 − Σweight`), never silently assumed 0.
 */
export function sumPortfolioWeights(
  positions: ReadonlyArray<{ weight?: number | null }>,
): number | null {
  let total = 0;
  let known = 0;
  for (const position of positions) {
    if (position.weight != null && Number.isFinite(position.weight)) {
      total += position.weight;
      known += 1;
    }
  }
  return known === 0 ? null : total;
}

/** Width (0..100) of a weight bar; a missing weight renders a zero-width bar. */
export function weightBarPct(weight: number | null | undefined): number {
  if (weight == null || !Number.isFinite(weight)) return 0;
  return Math.min(100, Math.max(0, weight * 100));
}

/**
 * `YYYY-MM-DD` (or an already complete ISO timestamp) → the UTC instant of that
 * trading day, which is what `formatDate` expects for a day-only value.
 */
export function tradingDayInstant(day: string): string {
  return day.length > 10 ? day : `${day}T00:00:00Z`;
}

/**
 * Classifies a derive-portfolio failure into the copy the page shows.
 *
 * 401 → sign in, 400 → the request or the account state was refused, 404 → the
 * route is not deployed yet or the account is gone, anything else (including a
 * network error, status `null`) → generic retry copy. Keeping the mapping here
 * leaves the component free of status branching and makes it testable.
 */
export function deriveErrorKey(status: number | null): TranslationKey {
  if (status === 401) return "paper.portfolio.derive.error.unauthorized";
  if (status === 400) return "paper.portfolio.derive.error.invalid";
  if (status === 404) return "paper.portfolio.derive.error.unavailable";
  return "paper.portfolio.derive.error.generic";
}

/* -------------------------------------------------------------------------- */
/* Gate records + apply-gate                                                   */
/* -------------------------------------------------------------------------- */

/** Count of passed checks in a persisted gate record (or a live verdict). */
export function gateChecksSummary(checks: ReadonlyArray<{ passed: boolean }>): {
  passed: number;
  total: number;
} {
  return { passed: checks.filter((check) => check.passed).length, total: checks.length };
}

const STRATEGY_STATE_KEYS: Record<string, TranslationKey> = {
  draft: "ledger.strategy.state.draft",
  probation: "ledger.strategy.state.probation",
  active: "ledger.strategy.state.active",
  weighted: "ledger.strategy.state.weighted",
  retired: "ledger.strategy.state.retired",
};

/**
 * Translated label of a strategy lifecycle state, or `null` for an unknown one.
 *
 * The transition comes from the apply-gate response (`from`/`to`); the labels are
 * the same ones the ledger uses for the lifecycle ladder, so a promotion reads
 * identically on both pages. `null` lets the caller fall back to the raw value
 * instead of hiding a state this build does not know.
 */
export function strategyStateKey(state: string): TranslationKey | null {
  return STRATEGY_STATE_KEYS[state] ?? null;
}

/**
 * Classifies an apply-gate failure into the copy the card shows.
 *
 * 401 → sign in; 403 → the role is below `researcher`; 422 → the promotion was
 * refused (the verdict was still stored); 423 → the KILL SWITCH is frozen;
 * 400 → the body was refused; 404 → endpoint not deployed or the account is
 * gone; anything else → generic retry. Keeping the mapping here keeps the
 * component free of status branching and makes the copy testable.
 */
export function applyGateErrorKey(status: number | null): TranslationKey {
  if (status === 401) return "paper.gateRecords.needSignIn";
  if (status === 403) return "paper.gateRecords.needRole";
  if (status === 422) return "paper.gateRecords.conflict";
  if (status === 423) return "paper.gateRecords.locked";
  if (status === 400) return "paper.gateRecords.invalid";
  if (status === 404) return "paper.gateRecords.unavailable";
  return "paper.gateRecords.generic";
}
