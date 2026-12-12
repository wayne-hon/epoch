import { formatCompact, formatPercent, formatPrice } from "@epoch/core";
import type { TranslationKey } from "@/lib/i18n";

/**
 * Pure geometry and colour rules behind the market treemap.
 *
 * The treemap is rendered as absolutely positioned `div`s (no chart library),
 * so all the arithmetic lives here and is unit-tested: a squarified layout that
 * preserves area proportionality, the A-share colour buckets (rising is red),
 * and the group ordering that puts the heaviest sector first.
 *
 * Nothing in this module touches React or the DOM, which keeps the geometry
 * usable from tests and from a future export/share image.
 */

/** Axis-aligned rectangle in container pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One input to the squarified layout. */
export interface WeightedItem<K extends string = string> {
  key: K;
  weight: number;
}

/** One placed rectangle of the squarified layout. */
export interface PlacedItem<K extends string = string> {
  key: K;
  rect: Rect;
}

/** One node (stock) of the treemap. */
export interface TreemapNodeInput {
  symbol: string;
  name: string;
  price: number | null;
  /** Ratio on the wire (`0.031` = +3.1%). */
  changePercent: number;
  /** Area weight (CNY market value / turnover); `null` falls back to equal weight. */
  weight: number | null;
  /** Display currency of `price`; the tooltip defaults to CNY (A-share desk). */
  currency?: string;
  /** Total market capitalisation in CNY, when the payload carries it. */
  marketCap?: number | null;
  /** Free-float market capitalisation in CNY, when the payload carries it. */
  floatMarketCap?: number | null;
  /** Turnover in CNY, the area weight of the turnover heatmap. */
  amount?: number | null;
}

/** One sector group of the treemap. */
export interface TreemapGroupInput {
  key: string;
  /** Label used verbatim (an API sector name). */
  label: string;
  /** Dictionary key for generated groups (pools/boards/movers fallback). */
  labelKey?: TranslationKey;
  nodes: readonly TreemapNodeInput[];
}

/** One laid-out sector group, ready for absolute positioning. */
export interface TreemapGroupLayout {
  key: string;
  label: string;
  labelKey?: TranslationKey;
  /** The whole group area, header band included. */
  rect: Rect;
  /** Header band the group label renders in (already subtracted from nodes). */
  headerRect: Rect;
  nodes: TreemapNodeInput[];
  /** Sum of effective node weights (equal weighting when data is missing). */
  totalWeight: number;
  /** Weighted mean change of the group, a ratio like the node values. */
  averageChange: number;
  tiles: Array<{ node: TreemapNodeInput; rect: Rect }>;
}

/** Full layout result for one container size. */
export interface TreemapLayout {
  groups: TreemapGroupLayout[];
}

/** Options for {@link layoutTreemap}. */
export interface TreemapLayoutOptions {
  width: number;
  height: number;
  /** Height of the sector label band inside each group; defaults to 18. */
  headerHeight?: number;
  /** Inset between groups and between a header and its tiles; defaults to 2. */
  gap?: number;
}

/** Area weight of one node: missing weights become 1 (equal squares). */
export function effectiveWeight(node: Pick<TreemapNodeInput, "weight">): number {
  return node.weight !== null && Number.isFinite(node.weight) && node.weight > 0 ? node.weight : 1;
}

/**
 * Worst aspect ratio of a candidate row (classic squarify metric).
 *
 * `side` is the short side of the free rectangle and `scale` converts weight to
 * area. Higher is worse; `Infinity` for an empty row so the first item is always
 * admitted.
 */
function worstAspect<K extends string>(
  items: readonly WeightedItem<K>[],
  side: number,
  scale: number,
): number {
  if (items.length === 0 || side <= 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  let max = 0;
  let min = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const area = item.weight * scale;
    sum += area;
    if (area > max) max = area;
    if (area < min) min = area;
  }
  if (sum <= 0 || min <= 0) return Number.POSITIVE_INFINITY;
  const sideSquared = side * side;
  return Math.max((sideSquared * max) / (sum * sum), (sum * sum) / (sideSquared * min));
}

/**
 * Lays one row out along the shorter side of the free rectangle and returns the
 * remaining free space. All area comes from `weight * scale`, so the resulting
 * rectangles are proportional by construction.
 */
function layoutRow<K extends string>(
  row: readonly WeightedItem<K>[],
  free: Rect,
  scale: number,
  out: PlacedItem<K>[],
): Rect {
  const rowWeight = row.reduce((sum, item) => sum + item.weight, 0);
  if (rowWeight <= 0 || free.width <= 0 || free.height <= 0)
    return { ...free, width: 0, height: 0 };
  const rowArea = rowWeight * scale;

  if (free.width >= free.height) {
    // Tall rectangle: the row becomes a column, items stacked top to bottom.
    const columnWidth = Math.min(free.width, rowArea / free.height);
    let y = free.y;
    for (let index = 0; index < row.length; index += 1) {
      const item = row[index];
      if (!item) continue;
      const isLast = index === row.length - 1;
      const height = isLast
        ? Math.max(0, free.y + free.height - y)
        : Math.min(free.y + free.height - y, (item.weight * scale) / columnWidth);
      out.push({ key: item.key, rect: { x: free.x, y, width: columnWidth, height } });
      y += height;
    }
    return {
      x: free.x + columnWidth,
      y: free.y,
      width: Math.max(0, free.width - columnWidth),
      height: free.height,
    };
  }

  // Wide rectangle: the row becomes a strip, items left to right.
  const stripHeight = Math.min(free.height, rowArea / free.width);
  let x = free.x;
  for (let index = 0; index < row.length; index += 1) {
    const item = row[index];
    if (!item) continue;
    const isLast = index === row.length - 1;
    const width = isLast
      ? Math.max(0, free.x + free.width - x)
      : Math.min(free.x + free.width - x, (item.weight * scale) / stripHeight);
    out.push({ key: item.key, rect: { x, y: free.y, width, height: stripHeight } });
    x += width;
  }
  return {
    x: free.x,
    y: free.y + stripHeight,
    width: free.width,
    height: Math.max(0, free.height - stripHeight),
  };
}

/**
 * Squarified treemap (`Bruls, Huizing, van Wijk`) over a fixed rectangle.
 *
 * Items are sorted by descending weight, greedily packed into rows while the
 * worst aspect ratio of the row improves, and each row is laid along the
 * shorter side of the remaining space. The result covers the rectangle without
 * gaps (up to floating-point noise) and never overflows it.
 */
export function squarify<K extends string>(
  items: readonly WeightedItem<K>[],
  rect: Rect,
): PlacedItem<K>[] {
  const placed: PlacedItem<K>[] = [];
  if (rect.width <= 0 || rect.height <= 0) return placed;
  const usable = items
    .filter((item) => Number.isFinite(item.weight) && item.weight > 0)
    .slice()
    .sort((left, right) => right.weight - left.weight);
  if (usable.length === 0) return placed;

  const totalWeight = usable.reduce((sum, item) => sum + item.weight, 0);
  const scale = (rect.width * rect.height) / totalWeight;
  const queue = [...usable];
  let free: Rect = { ...rect };

  while (queue.length > 0 && free.width > 0.01 && free.height > 0) {
    const row: WeightedItem<K>[] = [];
    const shortSide = Math.min(free.width, free.height);
    while (queue.length > 0) {
      const candidate = queue[0];
      if (!candidate) break;
      const withCandidate = [...row, candidate];
      if (
        row.length > 0 &&
        worstAspect(withCandidate, shortSide, scale) > worstAspect(row, shortSide, scale)
      ) {
        break;
      }
      row.push(candidate);
      queue.shift();
    }
    free = layoutRow(row, free, scale, placed);
  }

  return placed;
}

/** Sorts groups by total weight (heaviest first); ties keep their key order. */
export function sortTreemapGroups(groups: readonly TreemapGroupInput[]): TreemapGroupInput[] {
  const total = (group: TreemapGroupInput) =>
    group.nodes.reduce((sum, node) => sum + effectiveWeight(node), 0);
  return [...groups]
    .filter((group) => group.nodes.length > 0)
    .sort((left, right) => {
      const delta = total(right) - total(left);
      return delta !== 0 ? delta : left.key.localeCompare(right.key);
    });
}

/** Sorts nodes by descending weight so the biggest tile lands first. */
export function sortTreemapNodes(nodes: readonly TreemapNodeInput[]): TreemapNodeInput[] {
  return [...nodes].sort((left, right) => {
    const delta = effectiveWeight(right) - effectiveWeight(left);
    return delta !== 0 ? delta : left.symbol.localeCompare(right.symbol);
  });
}

/** Weighted mean change of one group; equal weights when the data is missing. */
export function groupAverageChange(nodes: readonly TreemapNodeInput[]): number {
  let weightSum = 0;
  let changeSum = 0;
  for (const node of nodes) {
    const weight = effectiveWeight(node);
    weightSum += weight;
    changeSum += node.changePercent * weight;
  }
  return weightSum > 0 ? changeSum / weightSum : 0;
}

/**
 * Computes the full treemap: group rectangles first, then each group's tiles
 * inside the area left under its header band.
 */
export function layoutTreemap(
  groups: readonly TreemapGroupInput[],
  options: TreemapLayoutOptions,
): TreemapLayout {
  const { width, height } = options;
  const headerHeight = options.headerHeight ?? 18;
  const gap = options.gap ?? 2;
  if (width <= 0 || height <= 0) return { groups: [] };

  const sorted = sortTreemapGroups(groups);
  if (sorted.length === 0) return { groups: [] };

  const items: WeightedItem[] = sorted.map((group) => ({
    key: group.key,
    weight: group.nodes.reduce((sum, node) => sum + effectiveWeight(node), 0),
  }));
  const groupRects = new Map(
    squarify(items, { x: 0, y: 0, width, height }).map((item) => [item.key, item.rect]),
  );

  const laidOut: TreemapGroupLayout[] = [];
  for (const group of sorted) {
    const rect = groupRects.get(group.key);
    if (!rect) continue;
    const bandHeight = Math.min(headerHeight, rect.height * 0.45);
    const inner: Rect = {
      x: rect.x + gap,
      y: rect.y + bandHeight + gap,
      width: Math.max(0, rect.width - gap * 2),
      height: Math.max(0, rect.height - bandHeight - gap * 2),
    };
    const nodes = sortTreemapNodes(group.nodes);
    const nodeRects =
      inner.width > 1 && inner.height > 1
        ? squarify(
            nodes.map((node) => ({ key: node.symbol, weight: effectiveWeight(node) })),
            inner,
          )
        : [];
    const bySymbol = new Map(nodes.map((node) => [node.symbol, node]));
    const tiles: Array<{ node: TreemapNodeInput; rect: Rect }> = [];
    for (const placed of nodeRects) {
      const node = bySymbol.get(placed.key);
      if (node) tiles.push({ node, rect: placed.rect });
    }
    laidOut.push({
      key: group.key,
      label: group.label,
      ...(group.labelKey ? { labelKey: group.labelKey } : {}),
      rect,
      headerRect: {
        x: rect.x + gap,
        y: rect.y + gap / 2,
        width: Math.max(0, rect.width - gap * 2),
        height: Math.max(0, bandHeight - gap / 2),
      },
      nodes,
      totalWeight: group.nodes.reduce((sum, node) => sum + effectiveWeight(node), 0),
      averageChange: groupAverageChange(group.nodes),
      tiles,
    });
  }
  return { groups: laidOut };
}

/* -------------------------------------------------------------------------- */
/* Colour scale                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Change buckets, A-share convention: **rising is red** (the design tokens were
 * named after the western convention, so `--color-down` is the red token).
 */
export type ChangeBucket =
  | "limitUp"
  | "strongUp"
  | "up"
  | "flat"
  | "down"
  | "strongDown"
  | "limitDown";

/** Bucket thresholds as ratios; a 10 % main-board limit maps to `limitUp`. */
export const CHANGE_THRESHOLDS = {
  limitUp: 0.095,
  strongUp: 0.04,
  flatBand: 0.0015,
  strongDown: -0.04,
  limitDown: -0.095,
} as const;

/** Buckets in display order, from the strongest rise to the strongest fall. */
export const CHANGE_BUCKET_ORDER: readonly ChangeBucket[] = [
  "limitUp",
  "strongUp",
  "up",
  "flat",
  "down",
  "strongDown",
  "limitDown",
];

/** Maps a change ratio to its colour bucket. */
export function changeBucket(changePercent: number): ChangeBucket {
  if (!Number.isFinite(changePercent)) return "flat";
  if (changePercent >= CHANGE_THRESHOLDS.limitUp) return "limitUp";
  if (changePercent >= CHANGE_THRESHOLDS.strongUp) return "strongUp";
  if (changePercent > CHANGE_THRESHOLDS.flatBand) return "up";
  if (changePercent >= -CHANGE_THRESHOLDS.flatBand) return "flat";
  if (changePercent > CHANGE_THRESHOLDS.strongDown) return "down";
  if (changePercent > CHANGE_THRESHOLDS.limitDown) return "strongDown";
  return "limitDown";
}

/**
 * Tile surface classes per bucket.
 *
 * Only design tokens are used (`bg-down` is the red token, `bg-up` the green
 * one), so a theme or colour-convention change never edits this file's colours —
 * just the tokens in `globals.css`.
 */
export const TILE_SURFACE_CLASS: Record<ChangeBucket, string> = {
  limitUp: "bg-down/90",
  strongUp: "bg-down/70",
  up: "bg-down/45",
  flat: "bg-panel/70",
  down: "bg-up/45",
  strongDown: "bg-up/70",
  limitDown: "bg-up/90",
};

/** Text tone inside a tile: legible on every bucket. */
export const TILE_TEXT_CLASS: Record<ChangeBucket, string> = {
  limitUp: "text-background",
  strongUp: "text-background",
  up: "text-foreground",
  flat: "text-muted",
  down: "text-foreground",
  strongDown: "text-background",
  limitDown: "text-background",
};

/** Signed change text tone outside the treemap (A-share: up red, down green). */
export function changeTextClass(changePercent: number): string {
  if (!Number.isFinite(changePercent) || Math.abs(changePercent) <= CHANGE_THRESHOLDS.flatBand) {
    return "text-muted";
  }
  return changePercent > 0 ? "text-down" : "text-up";
}

/* -------------------------------------------------------------------------- */
/* Hover tooltip                                                               */
/* -------------------------------------------------------------------------- */

/** How a tooltip row is rendered: neutral fact, price or signed change. */
export type TreemapTooltipKind = "price" | "change" | "value";

/** One labelled row of the hover tooltip. */
export interface TreemapTooltipRow {
  key: "price" | "change" | "marketCap" | "floatMarketCap" | "amount";
  labelKey: TranslationKey;
  /** Pre-formatted value; formatting is locale-stable (compact Intl units). */
  value: string;
  kind: TreemapTooltipKind;
}

/** A usable CNY magnitude: finite and positive. */
function isUsableValue(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Tooltip rows of one tile: price, change, then the capitalisation evidence.
 *
 * The area of the tile is a weight, and a weight the reader cannot inspect is
 * not an argument. Market cap and float cap are therefore printed whenever the
 * payload carries them; turnover is the amount heatmap's weight. A missing field
 * is skipped — never printed as zero — so the tooltip only ever shows numbers
 * the route actually published. Pure and unit-tested because the field list is
 * exactly the part that drifts when the map contract changes.
 */
export function treemapTooltipRows(node: TreemapNodeInput): TreemapTooltipRow[] {
  const rows: TreemapTooltipRow[] = [];
  if (node.price !== null && Number.isFinite(node.price) && node.price > 0) {
    rows.push({
      key: "price",
      labelKey: "home.desk.tooltipPrice",
      value: formatPrice(node.price, node.currency ?? "CNY"),
      kind: "price",
    });
  }
  rows.push({
    key: "change",
    labelKey: "home.desk.tooltipChange",
    value: formatPercent(node.changePercent),
    kind: "change",
  });
  if (isUsableValue(node.marketCap)) {
    rows.push({
      key: "marketCap",
      labelKey: "home.desk.tooltipMarketCap",
      value: formatCompact(node.marketCap, "CNY"),
      kind: "value",
    });
  }
  if (isUsableValue(node.floatMarketCap)) {
    rows.push({
      key: "floatMarketCap",
      labelKey: "home.desk.tooltipFloatMarketCap",
      value: formatCompact(node.floatMarketCap, "CNY"),
      kind: "value",
    });
  }
  if (isUsableValue(node.amount)) {
    rows.push({
      key: "amount",
      labelKey: "home.desk.tooltipWeight",
      value: formatCompact(node.amount, "CNY"),
      kind: "value",
    });
  }
  return rows;
}
