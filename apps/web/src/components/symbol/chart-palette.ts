/**
 * Resolves the chart palette from the design tokens instead of hard-coding
 * hex values.
 *
 * lightweight-charts paints on a canvas, so it cannot consume Tailwind classes
 * (`text-up`, `bg-down`, …). The tokens are still the single source of truth:
 * the `--color-*` custom properties defined in `app/globals.css` are read off
 * the chart container (they inherit from `:root`), normalised through a canvas
 * fillStyle and only then handed to the library. Theme switches and rebrands
 * therefore repaint the chart without touching this file.
 *
 * The A-share convention is encoded in one place: **rising is red**, which is
 * the design system's `--color-down` token (the tokens were named after the
 * Western convention), and falling is `--color-up` (green).
 */
import {
  type ChartOptions,
  ColorType,
  CrosshairMode,
  type DeepPartial,
  LineStyle,
} from "lightweight-charts";

export interface ChartPalette {
  /** Rising quote — A-share red (`--color-down`). */
  up: string;
  /** Falling quote — A-share green (`--color-up`). */
  down: string;
  /** Unchanged tick, or a series without a direction. */
  neutral: string;
  /** Average-price line (`--color-warning`). */
  average: string;
  /** Previous-close baseline (`--color-muted`). */
  baseline: string;
  text: string;
  grid: string;
  crosshair: string;
  /** Translucent fills for the volume histogram. */
  volumeUp: string;
  volumeDown: string;
  volumeNeutral: string;
  /** Drawing-tool ink (`--color-accent`) and its translucent fill. */
  drawing: string;
  drawingFill: string;
  /** Four identity colours for the compare overlay (tokens, never literals). */
  series: [string, string, string, string];
}

const SENTINEL = "#010203";

/**
 * Resolves any CSS colour to concrete sRGB bytes by *painting* it on a 1×1
 * canvas (the token palette is defined in `oklch()`, and browsers serialise
 * those as `lab()`/`oklch()` strings that lightweight-charts cannot parse).
 */
function resolveRgba(value: string): [number, number, number, number] | null {
  if (!value || typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = SENTINEL;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  try {
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    return [red as number, green as number, blue as number, (alpha as number) / 255];
  } catch {
    return null;
  }
}

function clampAlpha(value: number): number {
  return Math.min(1, Math.max(0, Math.round(value * 1000) / 1000));
}

/** Turns a CSS colour into `rgb()` / `rgba()` that canvas consumers accept. */
function normalise(value: string, fallback: string, alpha = 1): string {
  const rgba = resolveRgba(value) ?? resolveRgba(fallback);
  if (!rgba) return value || fallback;
  const [red, green, blue, baseAlpha] = rgba;
  const finalAlpha = clampAlpha(alpha * baseAlpha);
  return finalAlpha >= 1
    ? `rgb(${red}, ${green}, ${blue})`
    : `rgba(${red}, ${green}, ${blue}, ${finalAlpha})`;
}

/** Re-paints a palette colour at a given opacity (volume bars, grid lines). */
export function withAlpha(color: string, alpha: number): string {
  return normalise(color, color, alpha);
}

function readToken(style: CSSStyleDeclaration, token: string, fallback: string): string {
  const value = style.getPropertyValue(token).trim();
  return value ? normalise(value, fallback) : fallback;
}

/**
 * Reads the palette for one chart container. Falls back to the container's own
 * text colour (never a literal hex) when a token is missing.
 */
export function readChartPalette(element: HTMLElement): ChartPalette {
  const style = getComputedStyle(element);
  const text = normalise(style.color, style.color);
  const up = readToken(style, "--color-down", text);
  const down = readToken(style, "--color-up", text);
  const average = readToken(style, "--color-warning", text);
  const baseline = readToken(style, "--color-muted", text);
  const border = readToken(style, "--color-border", text);
  const accent = readToken(style, "--color-accent", text);
  const warning = readToken(style, "--color-warning", text);
  return {
    up,
    down,
    neutral: baseline,
    average,
    baseline,
    text,
    grid: withAlpha(border, 0.55),
    crosshair: withAlpha(baseline, 0.45),
    volumeUp: withAlpha(up, 0.35),
    volumeDown: withAlpha(down, 0.35),
    volumeNeutral: withAlpha(baseline, 0.35),
    drawing: accent,
    drawingFill: withAlpha(accent, 0.12),
    // Identity colours only (not up/down semantics): the first series is the
    // page's own symbol, the rest follow the legend order in `compare-panel.tsx`
    // (accent, warning, red token, green token).
    series: [accent, warning, down, up],
  };
}

/** Volume-bar colour for a tick/candle direction (A-share mapping). */
export function volumeColor(palette: ChartPalette, tone: "up" | "down" | "flat"): string {
  if (tone === "up") return palette.volumeUp;
  if (tone === "down") return palette.volumeDown;
  return palette.volumeNeutral;
}

interface ChartChromeOptions {
  height: number;
  /** Intraday is a fixed session; minute charts keep zoom/pan on. */
  interactive?: boolean;
  /** Day separators are useful once a chart spans several sessions. */
  verticalGrid?: boolean;
}

/** Shared chart chrome: transparent background, token text/grid/crosshair. */
export function chartOptions(
  palette: ChartPalette,
  { height, interactive = false, verticalGrid = false }: ChartChromeOptions,
): DeepPartial<ChartOptions> {
  return {
    width: 0,
    height,
    layout: {
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: palette.text,
      fontSize: 11,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      attributionLogo: false,
    },
    grid: {
      vertLines: { visible: verticalGrid, color: palette.grid },
      horzLines: { color: palette.grid },
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: {
        color: palette.crosshair,
        width: 1,
        style: LineStyle.Dashed,
        labelBackgroundColor: palette.text,
      },
      horzLine: {
        color: palette.crosshair,
        width: 1,
        style: LineStyle.Dashed,
        labelBackgroundColor: palette.text,
      },
    },
    rightPriceScale: {
      borderVisible: false,
      scaleMargins: { top: 0.1, bottom: 0.28 },
    },
    timeScale: {
      visible: false,
      borderVisible: false,
      rightOffset: 0,
      barSpacing: 6,
      fixLeftEdge: true,
      fixRightEdge: true,
    },
    handleScale: interactive,
    handleScroll: interactive,
  };
}
