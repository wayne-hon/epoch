import { builtinEndpoints } from "@epoch/datasource";
import type { Db } from "@epoch/db";
import { countInstrumentsByMarketAsset } from "@epoch/db";

/**
 * 数据覆盖矩阵（市场 × 资产类别）。
 *
 * 目标是把「基础设施」显性化：哪些市场/资产真的有标的与接口，哪些只是占位
 * 或完全缺失。数据来源分两层：
 * - 标的数量：库内 instruments 按 market/asset_class 聚合（真实存量）；
 * - 接口覆盖：注册表能力 id 解析出的市场与资产类别（数据源侧可做什么）。
 */

export const COVERAGE_MARKETS = [
  { id: "cn", zh: "A股", en: "China A" },
  { id: "hk", zh: "港股", en: "Hong Kong" },
  { id: "us", zh: "美股", en: "United States" },
  { id: "crypto", zh: "加密", en: "Crypto" },
] as const;

export const COVERAGE_ASSETS = [
  { id: "equity", zh: "股票", en: "Equity" },
  { id: "etf", zh: "ETF", en: "ETF" },
  { id: "fund", zh: "基金", en: "Fund" },
  { id: "index", zh: "指数", en: "Index" },
  { id: "futures", zh: "期货", en: "Futures" },
  { id: "crypto", zh: "加密货币", en: "Crypto" },
  { id: "fx", zh: "外汇", en: "FX" },
] as const;

const ASSET_BY_PREFIX: Record<string, string | null> = {
  equity: "equity",
  quote: "equity",
  index: "index",
  etf: "etf",
  fund: "fund",
  futures: "futures",
  crypto: "crypto",
  fx: "fx",
  market: null,
};

/** Classify a capability id (`equity.daily.cn`, `equity.daily.hk-us`, `crypto.quote`). */
export function classifyCapability(capability: string): {
  markets: string[];
  asset: string | null;
} {
  const markets: string[] = [];
  for (const market of ["cn", "hk", "us"] as const) {
    if (capability.endsWith(`.${market}`) || capability.includes(`.${market}.`))
      markets.push(market);
  }
  if (capability.includes("hk-us")) {
    if (!markets.includes("hk")) markets.push("hk");
    if (!markets.includes("us")) markets.push("us");
  }
  if (capability.includes("crypto")) markets.push("crypto");
  const head = capability.split(".")[0] ?? "";
  return {
    markets: [...new Set(markets)],
    asset: ASSET_BY_PREFIX[head] ?? null,
  };
}

export interface CoverageMatrixRow {
  market: string;
  counts: Record<string, number>;
}

/** One endpoint inside a (market, asset) view. */
export interface CoverageEndpoint {
  id: string;
  capability: string;
  vendor: string;
  tier: string;
  title: string;
}

export interface CoverageGroup {
  market: string;
  asset: string;
  endpoints: CoverageEndpoint[];
}

export interface DataCoverage {
  markets: typeof COVERAGE_MARKETS;
  assets: typeof COVERAGE_ASSETS;
  matrix: CoverageMatrixRow[];
  /** Per-market registry coverage. */
  registry: Record<string, { capabilities: number; endpoints: number }>;
  /** Assets with no instrument and no endpoint at all. */
  gaps: string[];
  /** Registry view: which endpoints serve each market × asset. */
  endpointGroups: CoverageGroup[];
}

export async function getDataCoverage(db: Db): Promise<DataCoverage> {
  const counts = await countInstrumentsByMarketAsset(db);

  const matrix: CoverageMatrixRow[] = COVERAGE_MARKETS.map((market) => ({
    market: market.id,
    counts: Object.fromEntries(
      COVERAGE_ASSETS.map((asset) => [
        asset.id,
        counts.find((row) => row.market === market.id && row.assetClass === asset.id)?.count ?? 0,
      ]),
    ),
  }));

  const capabilitySets = new Map<string, Set<string>>();
  const endpointCounts = new Map<string, number>();
  for (const endpoint of builtinEndpoints) {
    const capability = endpoint.capability;
    if (capability === undefined) continue;
    const { markets } = classifyCapability(capability);
    for (const market of markets) {
      const set = capabilitySets.get(market) ?? new Set<string>();
      set.add(capability);
      capabilitySets.set(market, set);
      endpointCounts.set(market, (endpointCounts.get(market) ?? 0) + 1);
    }
  }
  const registry = Object.fromEntries(
    COVERAGE_MARKETS.map((market) => [
      market.id,
      {
        capabilities: capabilitySets.get(market.id)?.size ?? 0,
        endpoints: endpointCounts.get(market.id) ?? 0,
      },
    ]),
  );

  const coveredAssets = new Set<string>();
  for (const endpoint of builtinEndpoints) {
    if (endpoint.capability === undefined) continue;
    const { asset } = classifyCapability(endpoint.capability);
    if (asset !== null) coveredAssets.add(asset);
  }
  const gaps = COVERAGE_ASSETS.filter((asset) => {
    const hasInstrument = matrix.some((row) => (row.counts[asset.id] ?? 0) > 0);
    return !hasInstrument && !coveredAssets.has(asset.id);
  }).map((asset) => asset.id);

  const groupMap = new Map<string, CoverageGroup>();
  for (const endpoint of builtinEndpoints) {
    if (endpoint.capability === undefined) continue;
    const { markets, asset } = classifyCapability(endpoint.capability);
    if (asset === null) continue;
    for (const market of markets) {
      const key = `${market}:${asset}`;
      const group = groupMap.get(key) ?? { market, asset, endpoints: [] };
      group.endpoints.push({
        id: endpoint.id,
        capability: endpoint.capability,
        vendor: endpoint.vendor ?? "unknown",
        tier: endpoint.tier,
        title: endpoint.title,
      });
      groupMap.set(key, group);
    }
  }
  const endpointGroups = [...groupMap.values()].sort(
    (left, right) =>
      left.market.localeCompare(right.market) ||
      left.asset.localeCompare(right.asset) ||
      left.endpoints[0]?.id.localeCompare(right.endpoints[0]?.id ?? "") ||
      0,
  );

  return {
    markets: COVERAGE_MARKETS,
    assets: COVERAGE_ASSETS,
    matrix,
    registry,
    gaps,
    endpointGroups,
  };
}
