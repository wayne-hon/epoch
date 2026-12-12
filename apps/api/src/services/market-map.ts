import type { DatasourceClient } from "@epoch/datasource";
import { type Db, listIndustryMarketRows } from "@epoch/db";
import {
  MARKET_MAP_BREADTH_BUCKETS,
  type MarketMapBlock,
  type MarketMapBreadth,
  type MarketMapBreadthBucket,
  type MarketMapGroup,
  type MarketMapIndustry,
  type MarketMapNode,
  type MarketMapWeight,
  type MarketMapWeightBasis,
} from "../contracts";
import type { TtlCache } from "../lib/cache";

/**
 * 全市场行业地图（`GET /api/v1/market/map`）。
 *
 * 两条数据路径，同一份聚合：
 *
 * 1. **live**：`quote.all.cn`（必盈 `hsrl/real/all`，一次 5,930 行的全市场快照）
 *    给出每只股票的实时价格、涨跌幅、成交额与**总市值/流通市值**。
 * 2. **stored**（回退）：按最新两根日线收盘算涨跌幅；面积用**反推总市值**
 *    （`instruments.shares_outstanding × close`，股本由 `db:sync-caps` 从实时
 *    快照的 市值/价 反推并落库，覆盖率 ≈99%），缺失时退成交额，再退等权，
 *    并如实报告 `weightBasis`。
 *
 * 这两条路径必须给出量级一致的面积：曾经 stored 只有 volume、客户端因此退化成
 * 等面积方块（3 万亿的银行画得和 30 亿小盘一样大），现在两条路径都按市值定尺寸。
 *
 * 口径：
 * - 节点 = 快照/存储中**能被本地 instruments 命名**的**股票**（名称与行业来自
 *   `instrument_industries`）；指数/ETF 不进入方块（其「市值」是成分股加总，会把
 *   但它们**计入 `breadth` 与 `total`**，所以市场宽度是真正的全市场口径；
 * - 权重按请求的 `weight` 选择：`marketCap`（默认）用总市值，缺失退流通市值；
 *   `amount` 用成交额；再缺失退等权，`weightBasis` 如实标注；
 * - 行业缺失归「其他」；组内按权重降序，组间按组权重和降序（大块优先）；
 * - `asOf` 是**数据日期**（live 取快照打印时钟的日期，stored 取最新日线日期），
 *   永远不是请求时刻；live 额外给 `updatedAt`（快照打印时钟）；
 * - `limit` 只截断节点数（默认 300），不截断 breadth。
 *
 * 结果缓存 60 秒：地图上的价格与市值只随行情变，60 秒足以合并同一页面上的多次
 * 请求，同时不会让「实时」变成谎话。
 */

/** Group label for equities without a classification (index/ETF rows are not tiles). */
export const OTHER_INDUSTRY = "其他";

/** 60s result cache (the route echoes it as `Cache-Control: public, max-age=60`). */
export const MARKET_MAP_CACHE_MS = 60_000;

/**
 * Cache key per (universe, weight, limit): the map has three inputs and each
 * combination is its own 60s window, so a home page sized by market cap never
 * serves a `/markets` request sized by turnover.
 */
export function marketMapCacheKey(
  universe: string,
  weight: MarketMapWeight,
  limit: number,
): string {
  return `market:map:${universe}:${weight}:${limit}`;
}

/** Default and hard bounds of the node count. */
export const MARKET_MAP_DEFAULT_LIMIT = 300;
export const MARKET_MAP_MIN_LIMIT = 100;
export const MARKET_MAP_MAX_LIMIT = 800;

/** Round ratios to six decimals so the wire value is stable and readable. */
function round6(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Breadth bucket of one change ratio — the executable form of the contract's
 * partition. `percent = changePercent × 100`; see `MARKET_MAP_BREADTH_BUCKETS`.
 */
export function breadthBucketOf(changePercent: number): MarketMapBreadthBucket {
  const percent = changePercent * 100;
  if (percent <= -7) return "≤-7";
  if (percent <= -5) return "-7~-5";
  if (percent <= -3) return "-5~-3";
  if (percent <= -1) return "-3~-1";
  if (percent < 1) return "-1~1";
  if (percent < 3) return "1~3";
  if (percent < 5) return "3~5";
  if (percent < 7) return "5~7";
  return "≥7";
}

/** Market breadth: nine bins plus up/down/flat. */
export function computeBreadth(nodes: readonly { changePercent: number }[]): MarketMapBreadth {
  const counts = new Map<MarketMapBreadthBucket, number>(
    MARKET_MAP_BREADTH_BUCKETS.map((bucket) => [bucket, 0]),
  );
  let up = 0;
  let down = 0;
  let flat = 0;
  for (const node of nodes) {
    const bucket = breadthBucketOf(node.changePercent);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    if (node.changePercent > 0) up += 1;
    else if (node.changePercent < 0) down += 1;
    else flat += 1;
  }
  return {
    bins: MARKET_MAP_BREADTH_BUCKETS.map((bucket) => ({
      bucket,
      count: counts.get(bucket) ?? 0,
    })),
    up,
    down,
    flat,
  };
}

/** A node plus the metadata the aggregation needs but the wire shape omits. */
interface AggregationNode {
  node: MarketMapNode;
  industry: string;
  /** Area weight in the requested basis; `0` when unusable (equal-weight split). */
  weight: number;
}

/**
 * Weighted average change of a group.
 *
 * When no member carries a usable weight the average falls back to equal
 * weights, so a group with a missing weight cell still yields a defensible
 * number instead of 0.
 */
export function weightedChangePercent(
  members: readonly { changePercent: number; weight: number }[],
): number {
  if (members.length === 0) return 0;
  let weighted = 0;
  let totalWeight = 0;
  for (const member of members) {
    const weight = Number.isFinite(member.weight) && member.weight > 0 ? member.weight : 0;
    weighted += member.changePercent * weight;
    totalWeight += weight;
  }
  if (totalWeight > 0) return round6(weighted / totalWeight);
  return round6(members.reduce((sum, member) => sum + member.changePercent, 0) / members.length);
}

/** The slice of `DatasourceClient` the map needs (fake clients satisfy it). */
export interface MarketMapDatasourceClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

export interface BuildMarketMapOptions {
  /** Area basis; `marketCap` (default) needs the live whole-market snapshot. */
  weight?: MarketMapWeight;
  /** Live snapshot client; when omitted the map is built from storage only. */
  client?: MarketMapDatasourceClient;
  /** Maximum node count (breadth always covers the whole market). */
  limit?: number;
}

/** One row of the live whole-market snapshot, after validation. */
interface LiveRow {
  symbol: string;
  price: number;
  changePercent: number;
  amount?: number;
  marketCap?: number;
  floatMarketCap?: number;
  time: string;
}

/** Narrows the `quote.all.cn` payload without trusting its shape. */
function readLiveRows(data: unknown): LiveRow[] {
  const record = data as { quotes?: unknown } | null;
  const quotes = Array.isArray(record?.quotes) ? record.quotes : [];
  const rows: LiveRow[] = [];
  for (const raw of quotes) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const symbol = typeof row.symbol === "string" ? row.symbol : undefined;
    const price = typeof row.price === "number" ? row.price : undefined;
    const changePercent = typeof row.changePercent === "number" ? row.changePercent : undefined;
    const time = typeof row.time === "string" ? row.time : undefined;
    if (symbol === undefined || price === undefined || changePercent === undefined) continue;
    if (time === undefined) continue;
    const number = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    const amount = number(row.amount);
    const marketCap = number(row.marketCap);
    const floatMarketCap = number(row.floatMarketCap);
    rows.push({
      symbol,
      price,
      changePercent,
      time,
      ...(amount === undefined ? {} : { amount }),
      ...(marketCap === undefined ? {} : { marketCap }),
      ...(floatMarketCap === undefined ? {} : { floatMarketCap }),
    });
  }
  return rows;
}

/** `YYYY-MM-DD` of a `+08:00` ISO clock (the exchange's calendar day). */
function shanghaiDateOf(iso: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T/.exec(iso);
  return match?.[1];
}

/**
 * Build the map from storage (the fallback path).
 *
 * Sized by traded volume because the candle store is the only evidence available
 * — no turnover and no market cap — and the basis is reported as `volume`
 * rather than disguised as turnover.
 */
/**
 * Basis a stored aggregation can honestly claim.
 *
 * `marketCap` needs a reverse-derived market cap (shares × close) on ≥80% of the
 * nodes — the same threshold the client uses before it trusts a column.
 */
function storedBasis(aggregation: readonly AggregationNode[]): MarketMapWeightBasis {
  if (aggregation.length === 0) return "equal";
  const caps = aggregation.filter((entry) => (entry.node.marketCap ?? 0) > 0).length;
  const amounts = aggregation.filter((entry) => (entry.node.amount ?? 0) > 0).length;
  const total = aggregation.length;
  if (caps / total >= 0.8) return "marketCap";
  if (amounts / total >= 0.8) return "amount";
  return "equal";
}
async function buildStoredMap(
  db: Db,
  limit: number,
): Promise<{
  block: MarketMapBlock;
  /** Equity tiles (indices/ETFs are excluded from the canvas). */
  aggregation: AggregationNode[];
  /** Every instrument with two usable closes, for breadth/total. */
  breadthNodes: Array<{ changePercent: number }>;
  asOf: string;
}> {
  const rows = await listIndustryMarketRows(db, "cn");
  const aggregation: AggregationNode[] = [];
  let skipped = 0;
  let withoutIndustry = 0;
  let nonEquity = 0;
  let newestTs = 0;

  const breadthNodes: Array<{ changePercent: number }> = [];
  for (const row of rows) {
    // Only stocks are tiles. Index/ETF rows carry a constituent-sized "market
    // cap" in the snapshot, so drawing them turned one index into 80% of the
    // canvas and squeezed every industry — the exact reason banks looked tiny.
    if (row.assetClass !== "equity") {
      nonEquity += 1;
      if (row.close !== null && row.prevClose !== null && row.close > 0 && row.prevClose > 0) {
        breadthNodes.push({ changePercent: round6(row.close / row.prevClose - 1) });
      }
      continue;
    }
    const { close, prevClose } = row;
    if (
      row.ts === null ||
      close === null ||
      prevClose === null ||
      !Number.isFinite(close) ||
      !Number.isFinite(prevClose) ||
      close <= 0 ||
      prevClose <= 0
    ) {
      skipped += 1;
      continue;
    }
    const changePercent = round6(close / prevClose - 1);
    const industry =
      row.industry !== null && row.industry.trim().length > 0
        ? row.industry.trim()
        : OTHER_INDUSTRY;
    if (industry === OTHER_INDUSTRY) withoutIndustry += 1;
    newestTs = Math.max(newestTs, row.ts);
    breadthNodes.push({ changePercent });
    // Sizing evidence for the stored fallback. Without it the client degrades to
    // equal squares (a 3T bank drawn like a 30B small cap) — exactly what this
    // path produced while the live snapshot was unavailable.
    const marketCap =
      row.sharesOutstanding !== null && row.sharesOutstanding > 0
        ? row.sharesOutstanding * close
        : undefined;
    const amount = row.volume !== null ? close * row.volume : undefined;
    aggregation.push({
      node: {
        symbol: row.symbol,
        name: row.name,
        price: close,
        changePercent,
        ...(marketCap === undefined ? {} : { marketCap }),
        ...(amount === undefined ? {} : { amount }),
      },
      industry,
      // Same basis the client will paint with: market cap first (reverse-derived
      // from shares × close), then turnover, then volume. Group rectangles are
      // ordered by this weight, so ordering and area must agree.
      weight:
        marketCap ?? (row.volume !== null && Number.isFinite(row.volume) ? close * row.volume : 0),
    });
  }

  if (aggregation.length === 0) {
    return {
      block: {
        status: "unavailable",
        note: "No stored daily close pair exists for the cn instruments; run an ingest (pnpm db:ingest:universe) and the industry sync (pnpm db:sync-industries) first.",
      },
      aggregation,
      breadthNodes,
      asOf: "1970-01-01",
    };
  }

  const notes: string[] = [];
  if (nonEquity > 0) {
    notes.push(
      `${nonEquity} index/ETF instrument(s) are excluded from the tiles; their breadth still counts.`,
    );
  }
  if (skipped > 0) {
    notes.push(
      `${skipped} cn instrument(s) had fewer than two usable daily closes and are not on the map.`,
    );
  }
  if (withoutIndustry > 0) {
    notes.push(
      `${withoutIndustry} map node(s) have no industry classification and are grouped under 「${OTHER_INDUSTRY}」.`,
    );
  }
  if (aggregation.length > limit) {
    notes.push(`Only the ${limit} heaviest tiles are drawn; breadth covers ${aggregation.length}.`);
  }

  return {
    block: {
      status: "ok",
      ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
    },
    aggregation,
    breadthNodes,
    // The actual data date of the newest stored bar — never the request clock.
    asOf: new Date(newestTs).toISOString().slice(0, 10),
  };
}

/** Group the aggregation into the wire shape. */
function assembleGroups(
  aggregation: readonly AggregationNode[],
  _weight: MarketMapWeight,
): { groups: MarketMapGroup[]; industries: MarketMapIndustry[] } {
  const grouped = new Map<string, AggregationNode[]>();
  for (const entry of aggregation) {
    const bucket = grouped.get(entry.industry);
    if (bucket === undefined) grouped.set(entry.industry, [entry]);
    else bucket.push(entry);
  }

  const groups: MarketMapGroup[] = [...grouped.entries()]
    .map(([industry, members]) => ({
      industry,
      changePercent: weightedChangePercent(
        members.map((member) => ({
          changePercent: member.node.changePercent,
          weight: member.weight,
        })),
      ),
      nodes: [...members]
        .sort(
          (left, right) =>
            right.weight - left.weight ||
            right.node.changePercent - left.node.changePercent ||
            left.node.symbol.localeCompare(right.node.symbol),
        )
        .map((member) => member.node),
      // Weight sum decides the group order and the treemap's group area.
      weight: members.reduce((sum, member) => sum + Math.max(0, member.weight), 0),
    }))
    // Biggest industries first (that is what a market map is scanned for), then
    // the stronger performers, then a stable name order.
    .sort(
      (left, right) =>
        right.weight - left.weight ||
        right.nodes.length - left.nodes.length ||
        right.changePercent - left.changePercent ||
        left.industry.localeCompare(right.industry),
    );

  const industries: MarketMapIndustry[] = groups.map((group) => ({
    industry: group.industry,
    changePercent: group.changePercent,
    nodes: group.nodes.length,
    leader: group.nodes[0] as MarketMapNode,
  }));

  return {
    groups: groups.map(({ industry, changePercent, nodes }) => ({
      industry,
      changePercent,
      nodes,
    })),
    industries,
  };
}

/**
 * Whole-market industry map, live first and storage second.
 *
 * The live snapshot is used when a client is supplied and the capability
 * answers; anything else (no licence, upstream error, empty payload) falls back
 * to the stored map and says so through `source: "stored"` and `weightBasis`.
 */
export async function buildMarketMap(
  db: Db,
  options: BuildMarketMapOptions = {},
): Promise<MarketMapBlock> {
  const weight = options.weight ?? "marketCap";
  const limit = options.limit ?? MARKET_MAP_DEFAULT_LIMIT;

  const storedPromise = buildStoredMap(db, limit);

  if (options.client !== undefined) {
    try {
      const run = await options.client.run("quote.all.cn", {}, { timeoutMs: 15_000 });
      const live = readLiveRows(run.data);
      if (live.length > 0) {
        const stored = await storedPromise;
        // Names + industries come from our own store; the live payload only
        // carries the vendor's codes, and we refuse to invent titles.
        const meta = new Map(
          stored.aggregation.map((entry) => [
            entry.node.symbol,
            { name: entry.node.name, industry: entry.industry },
          ]),
        );
        const aggregation: AggregationNode[] = [];
        let newestClock: string | undefined;
        for (const row of live) {
          const known = meta.get(row.symbol);
          if (known === undefined) continue;
          if (newestClock === undefined || row.time > newestClock) newestClock = row.time;
          const marketCap = row.marketCap ?? row.floatMarketCap;
          const weightValue =
            weight === "amount" ? (row.amount ?? 0) : (marketCap ?? row.amount ?? 0);
          const node: MarketMapNode = {
            symbol: row.symbol,
            name: known.name,
            price: row.price,
            changePercent: round6(row.changePercent),
            ...(row.amount === undefined ? {} : { amount: row.amount }),
            ...(row.marketCap === undefined ? {} : { marketCap: row.marketCap }),
            ...(row.floatMarketCap === undefined ? {} : { floatMarketCap: row.floatMarketCap }),
          };
          aggregation.push({ node, industry: known.industry, weight: weightValue });
        }

        if (aggregation.length > 0) {
          const anyWeight = aggregation.some((entry) => entry.weight > 0);
          const trimmed = [...aggregation]
            .sort((left, right) => right.weight - left.weight)
            .slice(0, limit);
          const { groups, industries } = assembleGroups(trimmed, weight);
          const asOf = newestClock === undefined ? undefined : shanghaiDateOf(newestClock);
          const notes: string[] = [];
          if (aggregation.length > limit) {
            notes.push(`Top ${limit} of ${aggregation.length} classified stocks are drawn.`);
          }
          if (!anyWeight) {
            notes.push("Neither market cap nor turnover was printed; tiles are equally sized.");
          }
          return {
            status: "ok",
            data: {
              asOf: asOf ?? "1970-01-01",
              source: "live",
              weightBasis: anyWeight ? weight : "equal",
              updatedAt: newestClock,
              groups,
              breadth: computeBreadth(live),
              industries,
              total: live.length,
              covered: aggregation.length,
              limit,
            },
            ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
          };
        }
      }
    } catch {
      // Fall through to the stored map; the block below reports `source: stored`.
    }
  }

  const stored = await storedPromise;
  if (stored.block.status !== "ok") return stored.block;

  const trimmed = [...stored.aggregation]
    .sort((left, right) => right.weight - left.weight)
    .slice(0, limit);
  const { groups, industries } = assembleGroups(trimmed, weight);

  return {
    status: "ok",
    data: {
      asOf: stored.asOf,
      source: "stored",
      // Declare the basis the tiles were actually sized by. Before the caps
      // sync this said `volume` while the client fell back to equal squares;
      // now the reverse-derived market cap is present for ~99% of the store.
      weightBasis: storedBasis(stored.aggregation),
      groups,
      breadth: computeBreadth(stored.breadthNodes),
      industries,
      total: stored.breadthNodes.length,
      covered: stored.aggregation.filter((entry) => entry.industry !== OTHER_INDUSTRY).length,
      limit,
    },
    ...(stored.block.note === undefined ? {} : { note: stored.block.note }),
  };
}

/**
 * Cached map loader (the route adds `Cache-Control: public, max-age=60`).
 *
 * Stale-while-revalidate at the block level: the live path needs one vendor
 * snapshot (~0.8–2s), so a cold request would otherwise stall the dashboard for
 * that long. A cold request with a client is answered from **storage** (the stored
 * map is a few ms and is labelled `source: "stored"` with its data date), while the
 * live block is built in the background and cached for the next request. Nothing
 * is ever guessed: the block always says which source it came from.
 */
export function getMarketMap(
  db: Db,
  cache: TtlCache,
  options: BuildMarketMapOptions & { universe?: string } = {},
): Promise<MarketMapBlock> {
  const weight = options.weight ?? "marketCap";
  const limit = options.limit ?? MARKET_MAP_DEFAULT_LIMIT;
  const key = marketMapCacheKey(options.universe ?? "cn", weight, limit);

  const cached = cache.get<MarketMapBlock>(key);
  if (cached !== undefined) {
    const remaining = cache.remainingMs(key) ?? 0;
    if (remaining < MARKET_MAP_CACHE_MS / 3) void refreshInBackground(db, cache, key, options);
    return Promise.resolve(cached);
  }

  if (options.client !== undefined) {
    return buildMarketMap(db, { ...options, weight, limit, client: undefined }).then((stored) => {
      void refreshInBackground(db, cache, key, options);
      return stored;
    });
  }
  return cache.wrap(key, MARKET_MAP_CACHE_MS, () =>
    buildMarketMap(db, { ...options, weight, limit }),
  );
}

/** Rebuild the live block and cache it; failures leave the previous entry alone. */
async function refreshInBackground(
  db: Db,
  cache: TtlCache,
  key: string,
  options: BuildMarketMapOptions,
): Promise<void> {
  try {
    const fresh = await buildMarketMap(db, options);
    if (fresh.status === "ok") cache.set(key, fresh, MARKET_MAP_CACHE_MS);
  } catch {
    // Keep serving whatever the cache already holds.
  }
}

/** Re-export so callers can type a client without importing the datasource package. */
export type { DatasourceClient };
