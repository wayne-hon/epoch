/**
 * Drawing tools for the daily K chart: trend line, horizontal line, vertical
 * line, rectangle and Fibonacci retracement.
 *
 * **Why an SVG overlay (not a lightweight-charts primitive).** The chart already
 * ships in the page bundle and exposes the two coordinate conversions the
 * overlay needs (`timeScale().coordinateToTime`, `series.coordinateToPrice`).
 * An SVG layer reuses those conversions, keeps every line node-independent (no
 * series slot to reserve), and lets the drawings render with DOM colours from
 * the design tokens. A v5 series primitive would draw inside the canvas but
 * would still need the same click→coordinate plumbing, so the overlay is the
 * smaller, more testable choice.
 *
 * This module is pure data: anchors, validation, serialisation and the
 * Fibonacci price ladder. The React/SVG painting lives in
 * `components/charts/price-chart.tsx`.
 */

/** The five tools the toolbar offers. */
export type DrawingKind = "trend" | "horizontal" | "vertical" | "rect" | "fibonacci";

export const DRAWING_KINDS: readonly DrawingKind[] = [
  "trend",
  "horizontal",
  "vertical",
  "rect",
  "fibonacci",
];

/** Tool requiring two clicks. */
export const TWO_POINT_KINDS: readonly DrawingKind[] = ["trend", "rect", "fibonacci"];

/** One chart-space anchor: a business day (or bar time) and a price. */
export interface DrawingAnchor {
  /** `YYYY-MM-DD` for daily bars; the chart's own time key otherwise. */
  time: string;
  price: number;
}

export type Drawing =
  | { id: string; kind: "horizontal"; price: number }
  | { id: string; kind: "vertical"; time: string }
  | { id: string; kind: "trend" | "rect" | "fibonacci"; from: DrawingAnchor; to: DrawingAnchor };

/** Anchors are capped so a long-lived symbol cannot grow `localStorage` without bound. */
export const MAX_DRAWINGS = 60;

/** localStorage key prefix; one entry per symbol. */
export const DRAWING_STORAGE_PREFIX = "epoch.symbol.drawings.";

/** localStorage key for one symbol. */
export function drawingStorageKey(symbol: string): string {
  return `${DRAWING_STORAGE_PREFIX}${symbol.trim().toUpperCase()}`;
}

/** Fibonacci ratios drawn between the two anchors. */
export const FIBONACCI_LEVELS: ReadonlyArray<{ ratio: number; label: string }> = [
  { ratio: 0, label: "0.0%" },
  { ratio: 0.236, label: "23.6%" },
  { ratio: 0.382, label: "38.2%" },
  { ratio: 0.5, label: "50.0%" },
  { ratio: 0.618, label: "61.8%" },
  { ratio: 0.786, label: "78.6%" },
  { ratio: 1, label: "100.0%" },
];

/** Whether a tool needs a second click before the drawing is complete. */
export function needsTwoPoints(kind: DrawingKind): boolean {
  return TWO_POINT_KINDS.includes(kind);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isTimeKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32;
}

function isAnchor(value: unknown): value is DrawingAnchor {
  if (typeof value !== "object" || value === null) return false;
  const anchor = value as Record<string, unknown>;
  return isTimeKey(anchor.time) && isFiniteNumber(anchor.price) && anchor.price > 0;
}

/**
 * Validates one parsed entry.
 *
 * Unknown kinds, malformed anchors and non-positive prices are rejected so a
 * stale or hand-edited `localStorage` entry cannot crash the chart.
 */
export function isDrawing(value: unknown): value is Drawing {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 64)
    return false;
  if (typeof record.kind !== "string" || !DRAWING_KINDS.includes(record.kind as DrawingKind)) {
    return false;
  }
  switch (record.kind as DrawingKind) {
    case "horizontal":
      return isFiniteNumber(record.price) && record.price > 0;
    case "vertical":
      return isTimeKey(record.time);
    default:
      return isAnchor(record.from) && isAnchor(record.to);
  }
}

/**
 * Parses a serialised drawing list, dropping anything that fails validation.
 *
 * Accepts both a bare array and a `{ drawings: [...] }` envelope for forward
 * compatibility. Never throws: unparseable JSON is an empty canvas.
 */
export function parseDrawings(raw: string | null | undefined): Drawing[] {
  if (!raw) return [];
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(payload)
    ? payload
    : typeof payload === "object" &&
        payload !== null &&
        Array.isArray((payload as { drawings?: unknown }).drawings)
      ? (payload as { drawings: unknown[] }).drawings
      : [];
  return list.filter(isDrawing).slice(-MAX_DRAWINGS);
}

/** Serialises the list; `maxDrawings` keeps the most recent ones. */
export function serializeDrawings(drawings: readonly Drawing[]): string {
  return JSON.stringify(drawings.slice(-MAX_DRAWINGS));
}

/**
 * Appends a drawing, replacing the oldest entry when the cap is reached.
 *
 * Replacing rather than refusing keeps the tool usable: the user sees the old
 * line disappear, which is a visible consequence instead of a silent no-op.
 */
export function addDrawing(drawings: readonly Drawing[], drawing: Drawing): Drawing[] {
  const next = [...drawings, drawing];
  return next.length <= MAX_DRAWINGS ? next : next.slice(next.length - MAX_DRAWINGS);
}

/** Removes one drawing by id. */
export function removeDrawing(drawings: readonly Drawing[], id: string): Drawing[] {
  return drawings.filter((drawing) => drawing.id !== id);
}

/**
 * Creates a drawing id.
 *
 * `crypto.randomUUID` exists in every browser this app targets; the counter
 * fallback keeps unit tests (node without a secure context) working.
 */
let drawingCounter = 0;
export function createDrawingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  drawingCounter += 1;
  return `drawing-${Date.now().toString(36)}-${drawingCounter}`;
}

/**
 * Builds a finished drawing from the completed clicks.
 *
 * `first`/`second` are chart-space points; the second click is required for
 * two-point tools and ignored for one-click tools.
 */
export function finalizeDrawing(
  kind: DrawingKind,
  first: DrawingAnchor,
  second?: DrawingAnchor,
): Drawing | null {
  if (!isAnchor(first)) return null;
  const id = createDrawingId();
  if (kind === "horizontal") return { id, kind, price: first.price };
  if (kind === "vertical") return { id, kind, time: first.time };
  if (!second || !isAnchor(second)) return null;
  return { id, kind, from: first, to: second };
}

/**
 * Price ladder of a Fibonacci retracement between two anchors.
 *
 * The levels interpolate linearly from `from.price` (0%) to `to.price` (100%),
 * so a drag downwards gives a conventional retracement ladder and an upwards
 * drag mirrors it. No percentage is invented beyond the standard ratios.
 */
export function fibonacciLadder(
  from: number,
  to: number,
): Array<{ ratio: number; label: string; price: number }> {
  if (!isFiniteNumber(from) || !isFiniteNumber(to)) return [];
  return FIBONACCI_LEVELS.map((level) => ({
    ratio: level.ratio,
    label: level.label,
    price: from + (to - from) * level.ratio,
  }));
}

/**
 * Human-readable range of a two-anchor drawing, for the persisted-count line.
 *
 * Kept pure so the chart does not need to reach into the component state for a
 * label it can compute from the data alone.
 */
export function drawingLabel(drawing: Drawing): string {
  switch (drawing.kind) {
    case "horizontal":
      return `H ${drawing.price}`;
    case "vertical":
      return `V ${drawing.time}`;
    default:
      return `${drawing.from.time} → ${drawing.to.time}`;
  }
}
