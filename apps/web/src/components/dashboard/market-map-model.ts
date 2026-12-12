import type { TranslationKey } from "@/lib/i18n";
import type {
  MarketMapBreadthData,
  MarketMapData,
  MarketMapGroup,
  MarketMapIndustry,
  MarketMapNode,
  MarketMapWeightBasis,
} from "@/lib/queries";
import type { BreadthBucket } from "./desk-model";
import { BREADTH_BAR_CLASS, BREADTH_TEXT_CLASS } from "./desk-model";
import { effectiveWeight, type TreemapGroupInput } from "./treemap-model";

/**
 * Pure view models behind the whole-market map.
 *
 * `/api/v1/market/map` returns a Shenwan industry tree (≈31 groups, ≈300
 * stocks), a 9-bin market-width histogram and an industry ranking. None of that
 * is React, so the bin mapping, the ranking order and the treemap conversion
 * live here and are unit-tested: they are the rules most likely to drift when
 * the route's wire shape settles.
 *
 * Everything degrades explicitly. The route needs a full industry sync before
 * it can answer `ok`, so the desk falls back to the older pools/boards heatmap
 * and derives the same ranking from whatever groups it has.
 */

/** One canonical market-width slot, from the strongest fall to the strongest rise. */
export interface MapBinSlot {
  key: string;
  labelKey: TranslationKey;
  /** Lower bound of the slot as a ratio; `-Infinity` for the open first slot. */
  min: number;
}

/**
 * The nine bins the map route publishes. An A-share tape is reported red-up, so
 * the negative slots are green text/bars and the positive ones red; the bar
 * classes below carry the intensity.
 */
export const MAP_BIN_SLOTS: readonly MapBinSlot[] = [
  { key: "down7", labelKey: "home.map.bin.down7", min: Number.NEGATIVE_INFINITY },
  { key: "down5", labelKey: "home.map.bin.down5", min: -0.07 },
  { key: "down3", labelKey: "home.map.bin.down3", min: -0.05 },
  { key: "down1", labelKey: "home.map.bin.down1", min: -0.03 },
  { key: "flat", labelKey: "home.map.bin.flat", min: -0.01 },
  { key: "up1", labelKey: "home.map.bin.up1", min: 0.01 },
  { key: "up3", labelKey: "home.map.bin.up3", min: 0.03 },
  { key: "up5", labelKey: "home.map.bin.up5", min: 0.05 },
  { key: "up7", labelKey: "home.map.bin.up7", min: 0.07 },
];

/**
 * Bar fill and text tone per slot, tokens only.
 *
 * The design tokens follow the western convention (`up` is the green token), so
 * a falling slot uses `bg-up` and a rising one `bg-down`; only these two rows
 * would change for a market that colours the other way around.
 */
export const MAP_BIN_BAR_CLASS: readonly string[] = [
  "bg-up/85",
  "bg-up/60",
  "bg-up/38",
  "bg-up/22",
  "bg-panel/80",
  "bg-down/22",
  "bg-down/38",
  "bg-down/60",
  "bg-down/85",
];

export const MAP_BIN_TEXT_CLASS: readonly string[] = [
  "text-up",
  "text-up",
  "text-up",
  "text-up",
  "text-muted",
  "text-down",
  "text-down",
  "text-down",
  "text-down",
];

/** One rendered histogram row: a canonical slot plus its count. */
export interface MapBreadthRow extends BreadthBucket {
  /** Fill class for the bar (9 intensity levels). */
  barClass: string;
  /** Text class for the count. */
  textClass: string;
}

/** `-7`/`+7`/`<=-7` → 0.07 in ratio space; `null` when the label carries no number. */
export function parseBinBoundary(label: string): number | null {
  const match = /[-+]?\d+(?:\.\d+)?/.exec(label.trim());
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value / 100 : null;
}

/**
 * Slot index of one wire bucket label.
 *
 * The map route may print the bins as `≤-7`, `-7~-5`, … or as bare lower bounds;
 * the first signed number is read as the slot's lower bound (`≤` pins the first
 * slot, `≥` the last). Anything unparseable returns `null` and falls back to the
 * positional order, which is the documented order of the nine bins.
 */
export function binSlotIndex(label: string): number | null {
  const trimmed = label.trim();
  if (/^[≤<]/.test(trimmed)) return 0;
  if (/^[≥>]/.test(trimmed)) return MAP_BIN_SLOTS.length - 1;
  const boundary = parseBinBoundary(trimmed);
  if (boundary === null) return null;
  // `-0` from a flat label is the same slot as `+0`.
  const normalized = Math.abs(boundary) < 1e-9 ? 0 : boundary;
  const index = MAP_BIN_SLOTS.findIndex((slot) => Math.abs(slot.min - normalized) < 1e-9);
  return index >= 0 ? index : null;
}

/**
 * Maps the route's bins onto the nine canonical slots.
 *
 * A missing slot stays `null` (not 0): "the route did not report this bin" and
 * "no stock fell more than 7%" are different statements. When the payload sends
 * exactly nine unparseable labels, positional order is the documented fallback.
 */
export function breadthRowsFromBins(
  bins: readonly { bucket: string; count: number }[],
): MapBreadthRow[] {
  const counts: Array<number | null> = MAP_BIN_SLOTS.map(() => null);
  const positional = bins.length === MAP_BIN_SLOTS.length;
  bins.forEach((bin, position) => {
    const parsed = binSlotIndex(bin.bucket);
    const index = parsed ?? (positional ? position : null);
    if (index === null || index < 0 || index >= counts.length) return;
    if (counts[index] === null) counts[index] = bin.count;
  });
  return MAP_BIN_SLOTS.map((slot, index) => {
    const barClass = MAP_BIN_BAR_CLASS[index] ?? "bg-panel/80";
    const textClass = MAP_BIN_TEXT_CLASS[index] ?? "text-muted";
    const falling = index < 4;
    const rising = index > 4;
    return {
      key: slot.key,
      labelKey: slot.labelKey,
      count: counts[index] ?? null,
      tone: falling ? "fall" : rising ? "rise" : "accent",
      barClass,
      textClass,
    };
  });
}

/** Whole-market width; `null` when the map route did not report its bins. */
export function mapBreadthRows(breadth: MarketMapBreadthData | null | undefined): MapBreadthRow[] {
  if (!breadth || breadth.bins.length === 0) return [];
  return breadthRowsFromBins(breadth.bins);
}

/**
 * Adapts the older 3–4 bucket sentiment histogram (pools / boards / overview)
 * to the same row shape, so the left-column chart keeps one renderer while the
 * whole-market map is still syncing. The classes reuse the token map of the
 * fallback histogram instead of inventing a second colour scale.
 */
export function breadthRowsFromDeskBreadth(buckets: readonly BreadthBucket[]): MapBreadthRow[] {
  return buckets.map((bucket) => ({
    ...bucket,
    barClass: BREADTH_BAR_CLASS[bucket.tone],
    textClass: BREADTH_TEXT_CLASS[bucket.tone],
  }));
}

/** Up / down / flat counts as one tuple, filling the overview values when absent. */
export function mapBreadthTotals(
  breadth: MarketMapBreadthData | null | undefined,
  fallback: { advancing: number; declining: number; unchanged: number } | null,
): { up: number | null; down: number | null; flat: number | null } {
  if (breadth && (breadth.up > 0 || breadth.down > 0 || breadth.flat > 0)) {
    return { up: breadth.up, down: breadth.down, flat: breadth.flat };
  }
  if (fallback) {
    return { up: fallback.advancing, down: fallback.declining, flat: fallback.unchanged };
  }
  return { up: null, down: null, flat: null };
}

/* -------------------------------------------------------------------------- */
/* Industry ranking                                                            */
/* -------------------------------------------------------------------------- */

/** One row of the industry ranking table. */
export interface IndustryRankRow {
  industry: string;
  changePercent: number;
  nodeCount: number;
  leader: { symbol: string; name: string; changePercent: number } | null;
}

/** Deterministic string order that does not depend on the host locale. */
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Ranking order: strongest average change first, then the bigger group, then the
 * name. The tie-breakers matter on a quiet tape where many industries sit at
 * exactly 0, and a stable order stops the table from shuffling between polls.
 */
export function sortIndustryRows(rows: readonly IndustryRankRow[]): IndustryRankRow[] {
  return [...rows].sort(
    (left, right) =>
      right.changePercent - left.changePercent ||
      right.nodeCount - left.nodeCount ||
      compareText(left.industry, right.industry),
  );
}

/** Rows from the map route's own industry summary. */
export function industryRowsFromMap(
  industries: readonly MarketMapIndustry[] | undefined,
): IndustryRankRow[] {
  if (!industries || industries.length === 0) return [];
  return sortIndustryRows(
    industries.map((entry) => ({
      industry: entry.industry,
      changePercent: entry.changePercent,
      nodeCount: entry.nodeCount,
      leader: entry.leader,
    })),
  );
}

/**
 * Rows derived from treemap groups, used when the map route is not deployed.
 *
 * The average follows the same weight the tiles use (market cap when the group
 * carries caps, equal weight on the older pools/boards payload), because the
 * ranking and the heatmap must not disagree about what "industry average" means.
 * The leader is the strongest node of the group; an empty group is skipped
 * rather than ranked at 0%.
 */
export function industryRowsFromGroups(groups: readonly TreemapGroupInput[]): IndustryRankRow[] {
  const rows: IndustryRankRow[] = [];
  for (const group of groups) {
    const nodes = group.nodes;
    if (nodes.length === 0) continue;
    let weightedChange = 0;
    let totalWeight = 0;
    for (const node of nodes) {
      const weight = effectiveWeight(node);
      weightedChange += node.changePercent * weight;
      totalWeight += weight;
    }
    const leader = [...nodes].sort(
      (left, right) =>
        right.changePercent - left.changePercent || compareText(left.symbol, right.symbol),
    )[0];
    rows.push({
      industry: group.label,
      changePercent: totalWeight > 0 ? weightedChange / totalWeight : 0,
      nodeCount: nodes.length,
      leader: leader
        ? { symbol: leader.symbol, name: leader.name, changePercent: leader.changePercent }
        : null,
    });
  }
  return sortIndustryRows(rows);
}

/** First `limit` rows of the ranking (the desk shows about ten). */
export function topIndustryRows(rows: readonly IndustryRankRow[], limit = 10): IndustryRankRow[] {
  if (limit <= 0) return [];
  return rows.slice(0, limit);
}

/* -------------------------------------------------------------------------- */
/* Treemap conversion: market-cap weighting                                    */
/* -------------------------------------------------------------------------- */

/** Weight column the treemap can actually paint (float cap is a cap fallback). */
export type MapWeightBasis = "marketCap" | "amount" | "equal";

/**
 * Share of nodes that must carry a usable weight before a column is trusted.
 *
 * A sparse column is worse than none: the few nodes with market caps would take
 * all the area and squeeze the rest out of the canvas, so a column below this
 * coverage falls back to the next one (finally equal squares).
 */
export const MIN_WEIGHT_COVERAGE = 0.8;

/** How many painted nodes carry each weight column. */
export interface MapWeightCoverage {
  nodes: number;
  /** Nodes with a total or free-float market cap. */
  marketCap: number;
  /** Nodes with turnover. */
  amount: number;
}

/** Usable CNY magnitude: finite and positive. */
function usableMagnitude(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Coverage of both weight columns over a payload's nodes. */
export function mapWeightCoverage(
  groups: readonly Pick<MarketMapGroup, "nodes">[],
): MapWeightCoverage {
  let nodes = 0;
  let marketCap = 0;
  let amount = 0;
  for (const group of groups) {
    for (const node of group.nodes) {
      nodes += 1;
      if (usableMagnitude(node.marketCap) || usableMagnitude(node.floatMarketCap)) marketCap += 1;
      if (usableMagnitude(node.amount)) amount += 1;
    }
  }
  return { nodes, marketCap, amount };
}

/** Maps the route's/wire's declared basis onto the basis the client can paint. */
export function requestedMapBasis(weight: MarketMapWeightBasis | null | undefined): MapWeightBasis {
  if (weight === "amount") return "amount";
  if (weight === "equal") return "equal";
  return "marketCap";
}

/**
 * Picks the weight basis for one payload.
 *
 * Precedence: the basis the caller requested (or the payload declared), then the
 * other column if the first is too sparse, then equal squares. This is the
 * client half of the backend's `weightBasis` contract: the two must agree, and
 * when the route does not declare anything (older stored payload) the coverage
 * measurement decides instead of a hard-coded assumption.
 */
export function resolveMapWeightBasis(
  map: Pick<MarketMapData, "groups" | "weightBasis">,
  requested?: MarketMapWeightBasis,
): MapWeightBasis {
  const coverage = mapWeightCoverage(map.groups);
  if (coverage.nodes === 0) return "equal";
  const wanted = requestedMapBasis(requested ?? map.weightBasis);
  if (wanted === "equal") return "equal";
  if (wanted === "marketCap") {
    if (coverage.marketCap / coverage.nodes >= MIN_WEIGHT_COVERAGE) return "marketCap";
    if (coverage.amount / coverage.nodes >= MIN_WEIGHT_COVERAGE) return "amount";
    return "equal";
  }
  if (coverage.amount / coverage.nodes >= MIN_WEIGHT_COVERAGE) return "amount";
  if (coverage.marketCap / coverage.nodes >= MIN_WEIGHT_COVERAGE) return "marketCap";
  return "equal";
}

/**
 * Area weight of one map node under a basis.
 *
 * Market-cap basis: total cap → float cap → turnover. Turnover basis: turnover →
 * total cap → float cap. `null` means equal weight; the individual fallbacks
 * keep a partially covered payload from losing tiles instead of mixing scales
 * across whole groups.
 */
export function mapNodeWeight(
  node: Pick<MarketMapNode, "marketCap" | "floatMarketCap" | "amount">,
  basis: MapWeightBasis,
): number | null {
  if (basis === "equal") return null;
  const chain =
    basis === "amount"
      ? [node.amount, node.marketCap, node.floatMarketCap]
      : [node.marketCap, node.floatMarketCap, node.amount];
  for (const value of chain) {
    if (usableMagnitude(value)) return value;
  }
  return null;
}

/** A map payload converted for the treemap, plus the basis actually painted. */
export interface MapTreemapModel {
  groups: TreemapGroupInput[];
  /** Basis the route declared; `null` on payloads that predate market caps. */
  declared: MarketMapWeightBasis | null;
  /** Basis the client painted with after the coverage fallback. */
  basis: MapWeightBasis;
  /** Painted node count. */
  nodes: number;
  coverage: MapWeightCoverage;
  /** True when the payload's weight columns differ from the declared/requested basis. */
  degraded: boolean;
}

/**
 * Converts the whole-market map into the treemap's group input.
 *
 * Area is the stock's **total market capitalisation** (float cap → turnover →
 * equal weight when a cell is missing), and a group's area is the sum of its
 * members, so the rectangle an industry occupies is its share of the market cap
 * on the canvas. Group colour stays the market-cap weighted mean change, which
 * `layoutTreemap` derives from the same per-node weights. The group key is
 * namespaced so a map-backed group never collides with a pool/board fallback
 * group of the same label.
 */
export function mapTreemapModel(
  map: Pick<MarketMapData, "groups" | "weightBasis">,
  options?: { weight?: MarketMapWeightBasis },
): MapTreemapModel {
  const coverage = mapWeightCoverage(map.groups);
  const basis = resolveMapWeightBasis(map, options?.weight);
  const requested = requestedMapBasis(options?.weight ?? map.weightBasis);

  const groups: TreemapGroupInput[] = [];
  for (const group of map.groups) {
    if (group.nodes.length === 0) continue;
    groups.push({
      key: `map:${group.industry}`,
      label: group.industry,
      nodes: group.nodes.map((node) => ({
        symbol: node.symbol,
        name: node.name,
        price: node.price,
        changePercent: node.changePercent,
        weight: mapNodeWeight(node, basis),
        currency: "CNY",
        marketCap: node.marketCap,
        floatMarketCap: node.floatMarketCap,
        amount: node.amount,
      })),
    });
  }
  return {
    groups,
    declared: map.weightBasis,
    basis,
    nodes: coverage.nodes,
    coverage,
    degraded: basis !== requested,
  };
}

/** Groups only; kept as the thin wrapper the older call sites/tests use. */
export function mapTreemapGroups(
  map: Pick<MarketMapData, "groups" | "weightBasis">,
  options?: { weight?: MarketMapWeightBasis },
): TreemapGroupInput[] {
  return mapTreemapModel(map, options).groups;
}

/** Total number of stocks painted by the map (not the reported `total`). */
export function mapNodeCount(groups: readonly MarketMapGroup[]): number {
  return groups.reduce((sum, group) => sum + group.nodes.length, 0);
}

/**
 * True when `breadth` counts the whole market rather than the painted tiles.
 *
 * The live snapshot publishes the 9-bin width of all ≈5,930 A-shares while the
 * map paints the top 300 by market cap; the older stored map derived breadth
 * from the same 296 nodes, so only the former may be labelled 「全市场」.
 */
export function mapBreadthIsWholeMarket(
  map: Pick<MarketMapData, "total" | "groups"> | null | undefined,
): boolean {
  if (!map) return false;
  return map.total > mapNodeCount(map.groups);
}

/** Weighted mean change over every node of the map; `0` for an empty map. */
export function mapAverageChange(groups: readonly MarketMapGroup[]): number {
  let total = 0;
  let count = 0;
  for (const group of groups) {
    for (const node of group.nodes) {
      total += node.changePercent;
      count += 1;
    }
  }
  return count > 0 ? total / count : 0;
}

/* -------------------------------------------------------------------------- */
/* Universe switch                                                             */
/* -------------------------------------------------------------------------- */

/** Universes the map route can serve. */
export type MapUniverse = "cn" | "csi300";

/** Display order of the universe switch. */
export const MAP_UNIVERSES: readonly MapUniverse[] = ["cn", "csi300"];

/** Node budgets offered to the reader (the route caps them at 100–800). */
export const MAP_LIMIT_OPTIONS = [300, 500] as const;

/** Label key of one universe button. */
export const MAP_UNIVERSE_LABEL_KEY: Record<MapUniverse, TranslationKey> = {
  cn: "home.map.universeAll",
  csi300: "home.map.universeCsi300",
};

/** Hover hint of one universe button; the CSI 300 entry admits the approximation. */
export const MAP_UNIVERSE_HINT_KEY: Record<MapUniverse, TranslationKey> = {
  cn: "home.map.universeAllHint",
  csi300: "home.map.universeCsi300Hint",
};

/** Label of the basis the tiles are actually painted with. */
export const MAP_BASIS_LABEL_KEY: Record<MapWeightBasis, TranslationKey> = {
  marketCap: "home.map.basis.marketCap",
  amount: "home.map.basis.amount",
  equal: "home.map.basis.equal",
};
