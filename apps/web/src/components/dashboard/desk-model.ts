import type { MarketBreadth, MarketOverview } from "@epoch/core";
import type { TranslationKey } from "@/lib/i18n";
import type {
  MarketBoardRow,
  MarketBoardsResponse,
  MarketPoolKey,
  MarketPoolsResponse,
  MarketTreemapResponse,
} from "@/lib/queries";
import type { TreemapGroupInput, TreemapNodeInput } from "./treemap-model";

/**
 * Pure derivations behind the market desk.
 *
 * The desk prefers the dedicated `/market/treemap` and `/market/sparkline`
 * routes, but those ship in parallel with this UI. Everything the desk needs to
 * stay useful while they are missing is computed here:
 *
 * - a simplified treemap built from the pools, the derived board snapshot or the
 *   overview movers (explicitly labelled by source, never passed off as live);
 * - the sentiment histogram (limit-up / strong / broken / limit-down) from the
 *   same pools, with the board/overview fallbacks;
 * - short market dates for the freshness labels.
 *
 * Keeping this free of React makes the fallback hierarchy and the bucket rules
 * unit-testable, which is the part most likely to rot when the routes land.
 */

/** Where a desk block's numbers came from. `none` means nothing is available. */
export type DeskSource = "api" | "pools" | "boards" | "overview" | "none";

/** Resolved treemap for the middle column. */
export interface DeskTreemap {
  groups: TreemapGroupInput[];
  source: DeskSource;
  /** Raw `asOf`/trading date the source reported, when it has one. */
  asOf: string | null;
  /** True when the payload is a stored snapshot (`source: "cached"`). */
  cached: boolean;
}

/** Pools the desk reads for the sentiment strip, in display order. */
export const DESK_POOL_KEYS = ["limit_up", "strong", "broken", "limit_down"] as const;

/** A partial map of pool reads, as the dashboard holds them. */
export type DeskPools = Partial<Record<MarketPoolKey, MarketPoolsResponse | undefined>>;

/** Structural input of the fallback treemap builder. */
export interface FallbackTreemapInput {
  pools?: DeskPools;
  boards?: MarketBoardsResponse;
  overview?: Pick<MarketOverview, "movers">;
}

function isOk<T extends { status: string }>(
  response: T | undefined,
): response is Extract<T, { status: "ok" }> {
  return response?.status === "ok";
}

function poolRows(
  pools: DeskPools | undefined,
  key: MarketPoolKey,
): MarketPoolsResponse | undefined {
  return pools?.[key];
}

function poolNode(row: {
  symbol: string;
  name: string;
  price: number;
  changePercent: number;
  amount?: number;
  sealAmount?: number;
}): TreemapNodeInput {
  return {
    symbol: row.symbol,
    name: row.name,
    price: row.price,
    changePercent: row.changePercent,
    weight: row.amount ?? row.sealAmount ?? null,
  };
}

/**
 * Builds the simplified treemap from what the page already has.
 *
 * Hierarchy: sentiment pools first (they carry real names and amounts), then the
 * derived board snapshot, then the overview's top movers. Each path labels the
 * resulting groups with dictionary keys, so the UI can say exactly which source
 * painted the canvas.
 */
export function buildFallbackTreemap(input: FallbackTreemapInput): DeskTreemap {
  const { pools, boards, overview } = input;

  const poolGroups: TreemapGroupInput[] = [];
  let poolDate: string | null = null;
  const poolLabels: Array<[MarketPoolKey, TranslationKey]> = [
    ["limit_up", "home.pools.limitUp"],
    ["strong", "home.pools.strong"],
    ["broken", "home.pools.broken"],
    ["limit_down", "home.desk.limitDown"],
  ];
  for (const [key, labelKey] of poolLabels) {
    const response = poolRows(pools, key);
    if (!isOk(response) || response.data.rows.length === 0) continue;
    if (!poolDate && response.data.date) poolDate = response.data.date;
    poolGroups.push({
      key: `pool:${key}`,
      label: key,
      labelKey,
      nodes: response.data.rows.map(poolNode),
    });
  }
  if (poolGroups.length > 0)
    return { groups: poolGroups, source: "pools", asOf: poolDate, cached: true };

  if (isOk(boards)) {
    const boardData = boards.data;
    const group = (
      key: string,
      rows: readonly MarketBoardRow[],
      labelKey: TranslationKey,
    ): TreemapGroupInput | null =>
      rows.length > 0
        ? {
            key: `boards:${key}`,
            label: key,
            labelKey,
            nodes: rows.map((row) => ({
              symbol: row.symbol,
              name: row.name,
              price: row.price,
              changePercent: row.changePct,
              weight: row.turnover ?? null,
            })),
          }
        : null;
    const boardGroups = [
      group("limit_up", boardData.limitUp, "home.pools.limitUp"),
      group("near", boardData.nearLimit, "home.desk.nearLimit"),
      group("broken", boardData.broken, "home.pools.broken"),
    ].filter((entry): entry is TreemapGroupInput => entry !== null);
    if (boardGroups.length > 0) {
      return {
        groups: boardGroups,
        source: "boards",
        asOf: boardData.tradingDate || null,
        cached: true,
      };
    }
  }

  const movers = overview?.movers;
  if (movers && (movers.gainers.length > 0 || movers.losers.length > 0)) {
    const toNode = (instrument: (typeof movers.gainers)[number]): TreemapNodeInput => ({
      symbol: instrument.symbol,
      name: instrument.name,
      price: instrument.quote.price,
      changePercent: instrument.quote.changePercent,
      weight: instrument.quote.volume > 0 ? instrument.quote.volume : null,
      currency: instrument.currency,
    });
    const groups: TreemapGroupInput[] = [];
    if (movers.gainers.length > 0) {
      groups.push({
        key: "movers:gainers",
        label: "gainers",
        labelKey: "home.movers.gainers",
        nodes: movers.gainers.map(toNode),
      });
    }
    if (movers.losers.length > 0) {
      groups.push({
        key: "movers:losers",
        label: "losers",
        labelKey: "home.movers.losers",
        nodes: movers.losers.map(toNode),
      });
    }
    return { groups, source: "overview", asOf: null, cached: true };
  }

  return { groups: [], source: "none", asOf: null, cached: true };
}

/**
 * Resolves the treemap from an ordered list of route responses and degrades to
 * {@link buildFallbackTreemap}. The first payload with usable groups wins; a
 * payload with no nodes (e.g. the pools universe while the vendor pool is down)
 * is treated as missing, not as an empty market.
 */
export function resolveTreemap(
  responses: readonly (MarketTreemapResponse | undefined)[],
  fallback: FallbackTreemapInput,
): DeskTreemap {
  for (const response of responses) {
    if (!isOk(response)) continue;
    const groups = response.data.groups
      .filter((group) => group.nodes.length > 0)
      .map((group) => ({
        key: `api:${group.sector}`,
        label: group.sector,
        nodes: group.nodes.map((node) => ({
          symbol: node.symbol,
          name: node.name,
          price: node.price,
          changePercent: node.changePercent,
          weight: node.weight,
        })),
      }));
    if (groups.length > 0) {
      return {
        groups,
        source: "api",
        asOf: response.data.asOf || null,
        cached: response.data.source === "cached",
      };
    }
  }
  return buildFallbackTreemap(fallback);
}

/* -------------------------------------------------------------------------- */
/* Sentiment histogram                                                         */
/* -------------------------------------------------------------------------- */

/** Semantic tone of one histogram bar (A-share: rise red, fall green). */
export type BreadthTone = "rise" | "fall" | "warning" | "accent";

/** One bucket of the market-width histogram. `null` = the source could not say. */
export interface BreadthBucket {
  key: string;
  labelKey: TranslationKey;
  count: number | null;
  tone: BreadthTone;
}

/** Resolved histogram plus the source that produced it. */
export interface DeskBreadth {
  buckets: BreadthBucket[];
  source: DeskSource;
}

/** Bar fill classes per tone; tokens only, like the treemap surfaces. */
export const BREADTH_BAR_CLASS: Record<BreadthTone, string> = {
  rise: "bg-down/75",
  fall: "bg-up/75",
  warning: "bg-warning/75",
  accent: "bg-accent/75",
};

/** Count text classes per tone. */
export const BREADTH_TEXT_CLASS: Record<BreadthTone, string> = {
  rise: "text-down",
  fall: "text-up",
  warning: "text-warning",
  accent: "text-accent",
};

function poolCount(response: MarketPoolsResponse | undefined): number | null {
  return isOk(response) ? response.data.rows.length : null;
}

/** Limit-up / strong / broken / limit-down counts from the sentiment pools. */
export function breadthBucketsFromPools(pools: DeskPools | undefined): BreadthBucket[] {
  return [
    {
      key: "limitUp",
      labelKey: "home.pools.limitUp",
      count: poolCount(pools?.limit_up),
      tone: "rise",
    },
    {
      key: "strong",
      labelKey: "home.pools.strong",
      count: poolCount(pools?.strong),
      tone: "accent",
    },
    {
      key: "broken",
      labelKey: "home.pools.broken",
      count: poolCount(pools?.broken),
      tone: "warning",
    },
    {
      key: "limitDown",
      labelKey: "home.desk.limitDown",
      count: poolCount(pools?.limit_down),
      tone: "fall",
    },
  ];
}

/** Limit-up / near-limit / broken counts from the derived board snapshot. */
export function breadthBucketsFromBoards(
  boards: MarketBoardsResponse | undefined,
): BreadthBucket[] {
  if (!isOk(boards)) {
    return breadthBucketsFromPools(undefined);
  }
  return [
    {
      key: "limitUp",
      labelKey: "home.pools.limitUp",
      count: boards.data.limitUp.length,
      tone: "rise",
    },
    {
      key: "nearLimit",
      labelKey: "home.desk.nearLimit",
      count: boards.data.nearLimit.length,
      tone: "accent",
    },
    {
      key: "broken",
      labelKey: "home.pools.broken",
      count: boards.data.broken.length,
      tone: "warning",
    },
  ];
}

/** Advancing / declining / unchanged counts from the market overview. */
export function breadthBucketsFromOverview(breadth: MarketBreadth): BreadthBucket[] {
  return [
    {
      key: "advancing",
      labelKey: "home.breadth.advancing",
      count: breadth.advancing,
      tone: "rise",
    },
    {
      key: "declining",
      labelKey: "home.breadth.declining",
      count: breadth.declining,
      tone: "fall",
    },
    { key: "unchanged", labelKey: "home.desk.unchanged", count: breadth.unchanged, tone: "accent" },
  ];
}

/**
 * Picks the richest available histogram source: pools 鈫?boards 鈫?overview
 * breadth. The overview path is the only one that exists outside A-shares.
 */
export function resolveBreadth(input: {
  pools?: DeskPools;
  boards?: MarketBoardsResponse;
  breadth?: MarketBreadth;
}): DeskBreadth {
  const fromPools = breadthBucketsFromPools(input.pools);
  if (fromPools.some((bucket) => bucket.count !== null)) {
    return { buckets: fromPools, source: "pools" };
  }
  if (isOk(input.boards)) {
    return { buckets: breadthBucketsFromBoards(input.boards), source: "boards" };
  }
  if (input.breadth) {
    return { buckets: breadthBucketsFromOverview(input.breadth), source: "overview" };
  }
  return { buckets: fromPools, source: "none" };
}

/** Largest countable bucket; `0` when every bucket is unavailable. */
export function maxBreadthCount(buckets: readonly BreadthBucket[]): number {
  let max = 0;
  for (const bucket of buckets) {
    if (bucket.count !== null && bucket.count > max) max = bucket.count;
  }
  return max;
}

/**
 * Bar width as a fraction of the column, with a minimum visible sliver for a
 * non-zero count so "1 limit-up" is not lost next to "120 advancing".
 */
export function breadthBarRatio(count: number | null, max: number): number {
  if (count === null || count <= 0 || max <= 0) return 0;
  return Math.max(0.06, Math.min(1, count / max));
}

/* -------------------------------------------------------------------------- */
/* Freshness labels                                                            */
/* -------------------------------------------------------------------------- */

/**
 * `MM-DD` from a trading date or ISO instant, without going through the
 * visitor's time zone: pool dates and board snapshots are already exchange-local
 * calendar dates, and re-formatting an offset-less date can shift the day.
 */
export function shortDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  return `${match[2]}-${match[3]}`;
}

/** True when a treemap/histogram source is a cached snapshot rather than a live feed. */
export function isCachedSource(source: DeskSource): boolean {
  return source === "pools" || source === "boards" || source === "overview";
}

/** Human label key for a desk data source. */
export const DESK_SOURCE_LABEL_KEY: Record<DeskSource, TranslationKey> = {
  api: "home.desk.source.api",
  pools: "home.desk.source.pools",
  boards: "home.desk.source.boards",
  overview: "home.desk.source.overview",
  none: "home.desk.source.none",
};
