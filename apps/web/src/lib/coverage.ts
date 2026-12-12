import { API_URL, fetchJson } from "./api";

/**
 * 市场 × 资产覆盖矩阵（`GET /api/v1/system/coverage`）。
 *
 * 首页覆盖条、数据源页矩阵、数据源页注册分组三个视图共用这一份读模型，
 * 避免每处各写一遍 fetch + 类型。
 */
export interface CoverageMarket {
  id: string;
  zh: string;
  en: string;
}

export interface CoverageAsset {
  id: string;
  zh: string;
  en: string;
}

export interface CoverageEndpoint {
  id: string;
  capability: string;
  vendor: string;
  tier: string;
  title: string;
}

export interface CoverageData {
  markets: CoverageMarket[];
  assets: CoverageAsset[];
  matrix: Array<{ market: string; counts: Record<string, number> }>;
  registry: Record<string, { capabilities: number; endpoints: number }>;
  gaps: string[];
  endpointGroups: Array<{ market: string; asset: string; endpoints: CoverageEndpoint[] }>;
}

export async function fetchCoverage(): Promise<CoverageData> {
  return await fetchJson<CoverageData>(`${API_URL}/api/v1/system/coverage`, {
    cache: "no-store",
  });
}
