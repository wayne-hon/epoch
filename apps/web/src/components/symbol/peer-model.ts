import type { MarketMapData, MarketMapGroup, MarketMapNode } from "@/lib/queries";

/**
 * Industry positioning for the symbol page, derived from the whole-market map
 * (`GET /api/v1/market/map`, top 300 by market cap with Shenwan industry
 * groups).
 *
 * This is a *relative* view of the local universe, not an official index
 * membership: the page labels the source and says so. When the symbol is not in
 * the painted top-N, the caller renders 「未进入市值前 300」 instead of guessing a
 * rank.
 *
 * Pure and unit-tested.
 */

export interface IndustryLeader {
  symbol: string;
  name: string;
  changePercent: number;
}

export interface IndustryPosition {
  industry: string;
  /** 1-based market-cap rank inside the industry group. */
  rank: number;
  /** Group size (painted nodes). */
  total: number;
  /** Market-cap weighted change of the group (ratio). */
  groupChange: number;
  /** The group's leading stock by market cap, when reported. */
  leader: IndustryLeader | null;
  /** The symbol's own change (ratio), for the row. */
  changePercent: number;
  /** The symbol's market cap, when the map carries it. */
  marketCap: number | null;
}

function findGroup(groups: readonly MarketMapGroup[], symbol: string): MarketMapGroup | null {
  for (const group of groups) {
    if (group.nodes.some((node) => node.symbol === symbol)) return group;
  }
  return null;
}

/** Market-cap ranking; nodes without a cap sort after those with one. */
function rankNodes(nodes: readonly MarketMapNode[]): MarketMapNode[] {
  return [...nodes].sort((left, right) => {
    const leftCap = left.marketCap ?? -1;
    const rightCap = right.marketCap ?? -1;
    if (rightCap !== leftCap) return rightCap - leftCap;
    return left.symbol.localeCompare(right.symbol);
  });
}

/**
 * Locates a symbol in the industry groups.
 *
 * Returns `null` when the map has no group for the symbol (small caps outside
 * the top-N, or a map without industry coverage), which the UI renders as the
 * explicit 「未进入市值前 300」 state.
 */
export function findIndustryPosition(
  data: Pick<MarketMapData, "groups">,
  symbol: string,
): IndustryPosition | null {
  const group = findGroup(data.groups, symbol);
  if (!group) return null;
  const ranked = rankNodes(group.nodes);
  const index = ranked.findIndex((node) => node.symbol === symbol);
  if (index < 0) return null;
  const node = ranked[index] as MarketMapNode;
  const leader = ranked[0];
  return {
    industry: group.industry,
    rank: index + 1,
    total: ranked.length,
    groupChange: group.changePercent,
    leader: leader
      ? { symbol: leader.symbol, name: leader.name, changePercent: leader.changePercent }
      : null,
    changePercent: node.changePercent,
    marketCap: node.marketCap ?? null,
  };
}

/**
 * The group's leading stock (largest market cap) — used in the position card as
 * the 「龙头」 reference. Kept separate from the ranking so the leader can be
 * shown even for a symbol that is itself the leader.
 */
export function groupLeader(group: MarketMapGroup): IndustryLeader | null {
  const ranked = rankNodes(group.nodes);
  const first = ranked[0];
  if (!first) return null;
  return { symbol: first.symbol, name: first.name, changePercent: first.changePercent };
}
