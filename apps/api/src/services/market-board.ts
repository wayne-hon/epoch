import { getMarketDefinition, type InstrumentSummary } from "@epoch/core";
import {
  createDatasourceClient,
  DatasourceError,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import {
  type Db,
  getCandles,
  getFeaturedWatchlist,
  getUserWatchlists,
  resolveUniverse,
} from "@epoch/db";
import { z } from "zod";
import {
  BatchQuoteSchema,
  MarketPoolRowSchema,
  type MarketSparklineBlock,
  type MarketSparklineSeries,
  type MarketTreemapBlock,
  type MarketTreemapGroup,
  type MarketTreemapNode,
  type PoolName,
  type TreemapUniverse,
} from "../contracts";
import type { TtlCache } from "../lib/cache";
import { getSummaries } from "./market";

/**
 * Market-cockpit data layer: the sector treemap and the batched sparkline.
 *
 * `GET /api/v1/market/treemap` is a **live-first, storage-honest** aggregate:
 * the universe (featured watchlist, the three hot pools, or the index strip)
 * decides which symbols belong on the board, the interface layer supplies one
 * realtime batch per ≤20 symbols (the vendor charges one quota unit per call,
 * so a batch is never split), and every tile that the live feeds could not
 * answer falls back to the newest stored daily close. The response says which
 * of the two happened: `source: "live" | "cached"`, a per-tile `cached` flag,
 * and an `asOf` that is the vendor print clock for live data and the actual
 * data date for stored data — never the request clock.
 *
 * `GET /api/v1/market/sparkline` is the opposite shape on purpose: a pure
 * storage read of the last N daily closes per symbol, no datasource call, 60s
 * cache. The dashboard polls it for the inline charts that must not jitter.
 */

/** Realtime stock snapshot: one upstream request covers the whole batch. */
const QUOTE_BATCH_CAPABILITY = "quote.batch.cn";
/** Realtime index snapshot: no batch upstream, one call per index. */
const INDEX_QUOTE_CAPABILITY = "index.quote.cn";
/** Interface-layer capability for the five涨跌股池 (the treemap's pools universe). */
const POOL_CAPABILITY = "equity.pool.cn";

/** Per-upstream deadline: a degraded tile renders instead of hanging the page. */
const DATASOURCE_TIMEOUT_MS = 5_000;
/** Vendor cap on one `quote.batch.cn` call. */
const TREEMAP_BATCH_SIZE = 20;
/** Hard cap on upstream batch calls per treemap request. */
const TREEMAP_MAX_BATCHES = 3;
/** watchlist universe: at most three full batches of symbols. */
const WATCHLIST_MAX_SYMBOLS = TREEMAP_BATCH_SIZE * TREEMAP_MAX_BATCHES;
/** pools universe: the three hot pools, de-duplicated, at most 40 symbols. */
const POOLS_MAX_SYMBOLS = 40;
/** index universe: 3-5 index codes. */
const INDEX_MAX_SYMBOLS = 5;
/** The pools the treemap draws from, in display preference order. */
const TREEMAP_POOLS: readonly PoolName[] = ["limit_up", "strong", "broken"];
/** Group label for instruments whose `instruments.sector` is null/empty. */
const OTHER_SECTOR = "其他";

/** The treemap is a 2s realtime snapshot; the sparkline tolerates a minute. */
const TREEMAP_CACHE_MS = 2_000;
const SPARKLINE_CACHE_MS = 60_000;
const FEATURED_TTL_MS = 60_000;

/** Asia/Shanghai is UTC+8 all year (no DST); the pool feed is keyed by trade date. */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

/**
 * The slice of `DatasourceClient` this module needs.
 *
 * Declared structurally like `routes/market.ts`, so tests inject a fake client
 * (no network) while a real `DatasourceClient` satisfies it without adaptation.
 */
export interface MarketBoardDatasourceClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

let defaultClient: MarketBoardDatasourceClient | null = null;

/**
 * Process-wide interface-layer client.
 *
 * `registerBuiltinEndpoints()` is idempotent (it only adds missing ids), so this
 * lazy fallback is safe next to the datasource routes that register the same
 * catalog at import time.
 */
export function resolveMarketBoardDatasourceClient(): MarketBoardDatasourceClient {
  if (defaultClient === null) {
    registerBuiltinEndpoints();
    defaultClient = createDatasourceClient();
  }
  return defaultClient;
}

/** Test seam. `null` restores the lazy process-wide client. */
export function configureMarketBoardDatasourceClient(
  client: MarketBoardDatasourceClient | null = null,
): void {
  defaultClient = client;
}

/** Diagnostic fragment for a degraded block; never leaks URLs or the licence. */
function datasourceNote(label: string, error: unknown): string {
  if (error instanceof DatasourceError) return `${label} unavailable (${error.code})`;
  return `${label} unavailable`;
}

/** Today on the exchange calendar (`YYYY-MM-DD`, Asia/Shanghai). */
function exchangeToday(nowMs: number = Date.now()): string {
  return new Date(nowMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/** Freshest of two ISO instants, preserving the wire string of the winner. */
function laterIso(current: string | undefined, candidate: string | undefined): string | undefined {
  if (candidate === undefined) return current;
  const candidateMs = Date.parse(candidate);
  if (!Number.isFinite(candidateMs)) return current;
  const currentMs = current === undefined ? Number.NEGATIVE_INFINITY : Date.parse(current);
  if (!Number.isFinite(currentMs) || candidateMs >= currentMs) return candidate;
  return current;
}

/** De-duplicate while preserving the first occurrence. */
function dedupe(symbols: readonly string[]): string[] {
  return [...new Set(symbols)];
}

/** Sector group of a tile: its stored sector, or `其他` when absent. */
function sectorOf(summary: InstrumentSummary | undefined): string {
  const sector = summary?.sector?.trim();
  return sector !== undefined && sector.length > 0 ? sector : OTHER_SECTOR;
}

/**
 * Rectangle weight: turnover in 元 when the quote prints it, otherwise the
 * absolute move as a last-resort size. Mixing the two units is avoided when a
 * source has an amount; the fallback only applies to tiles without one.
 */
function weightOf(changePercent: number, amount: number | undefined): number {
  if (amount !== undefined && Number.isFinite(amount) && amount > 0) return amount;
  return Math.abs(changePercent);
}

/** One realtime quote as the treemap consumes it (normalised across both feeds). */
interface LiveTileQuote {
  price: number;
  changePercent: number;
  amount?: number;
  /** Vendor print clock (ISO-8601 with offset); the freshness proof. */
  time: string;
}

/** Normalised batch payload; the API re-validates the interface layer defensively. */
const BatchPayloadSchema = z.object({
  quotes: z.array(BatchQuoteSchema),
  skipped: z.number().int().nonnegative().optional(),
});

/**
 * Loose shape of one index quote payload.
 *
 * The licensed primary already carries `change`/`changePercent`; a declared
 * spare may print only price fields, so the change is derived here. A payload
 * without a vendor `time` is not a live print and is rejected: the treemap
 * dates cached tiles from storage, it never invents a realtime clock.
 */
const IndexSourceRowSchema = z.object({
  price: z.number().nonnegative(),
  prevClose: z.number().nonnegative(),
  change: z.number().optional(),
  changePercent: z.number().optional(),
  amount: z.number().nonnegative().optional(),
  time: z.iso.datetime({ offset: true }).optional(),
});

/** Normalised pool payload; the API re-validates it defensively. */
const PoolRowsPayloadSchema = z.object({
  rows: z.array(MarketPoolRowSchema),
});

/**
 * Fetch the stock symbols in the vendor-capped batches (≤20 each, ≤3 calls).
 *
 * Failures are non-fatal by design: a batch that fails simply contributes no
 * live tiles and the assembly falls back to stored closes for those symbols.
 * There is deliberately no per-symbol retry — the whole point of
 * `quote.batch.cn` is one upstream request per 20 codes.
 */
async function loadBatchQuotes(
  client: MarketBoardDatasourceClient,
  symbols: readonly string[],
): Promise<Map<string, LiveTileQuote>> {
  const quotes = new Map<string, LiveTileQuote>();
  const batches: string[][] = [];
  for (let offset = 0; offset < symbols.length; offset += TREEMAP_BATCH_SIZE) {
    if (batches.length >= TREEMAP_MAX_BATCHES) break;
    batches.push(symbols.slice(offset, offset + TREEMAP_BATCH_SIZE));
  }
  const results = await Promise.allSettled(
    batches.map((batch) =>
      client.run(QUOTE_BATCH_CAPABILITY, { symbols: batch }, { timeoutMs: DATASOURCE_TIMEOUT_MS }),
    ),
  );
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const parsed = BatchPayloadSchema.safeParse(result.value.data);
    if (!parsed.success) continue;
    for (const quote of parsed.data.quotes) {
      quotes.set(quote.symbol, {
        price: quote.price,
        changePercent: quote.changePercent,
        amount: quote.amount,
        time: quote.time,
      });
    }
  }
  return quotes;
}

/** Fetch one live quote per index symbol (no batch upstream exists for indices). */
async function loadIndexQuotes(
  client: MarketBoardDatasourceClient,
  symbols: readonly string[],
): Promise<Map<string, LiveTileQuote>> {
  const quotes = new Map<string, LiveTileQuote>();
  const results = await Promise.allSettled(
    symbols.map((symbol) =>
      client.run(INDEX_QUOTE_CAPABILITY, { symbol }, { timeoutMs: DATASOURCE_TIMEOUT_MS }),
    ),
  );
  results.forEach((result, index) => {
    const symbol = symbols[index];
    if (symbol === undefined || result.status !== "fulfilled") return;
    const parsed = IndexSourceRowSchema.safeParse(result.value.data);
    if (!parsed.success) return;
    const row = parsed.data;
    // Without a vendor clock the row is a snapshot of unknown vintage: the tile
    // must fall back to the stored close and be dated from storage instead.
    if (row.time === undefined) return;
    const change = row.change ?? row.price - row.prevClose;
    const changePercent = row.changePercent ?? (row.prevClose > 0 ? change / row.prevClose : 0);
    quotes.set(symbol, {
      price: row.price,
      changePercent,
      ...(row.amount === undefined ? {} : { amount: row.amount }),
      time: row.time,
    });
  });
  return quotes;
}

/** The symbols a universe contributes, plus the pool-name hints for pool rows. */
interface UniversePlan {
  symbols: string[];
  /** Vendor names for pool rows that are not in our instrument catalog yet. */
  names: Map<string, string>;
  /** Universe-level degradation (an unavailable pool, a truncated list). */
  note?: string;
}

/**
 * Resolve the universe into symbol candidates.
 *
 * - `watchlist`: a signed-in user's own watchlists when a `userId` is supplied,
 *   otherwise the featured watchlist (the dashboard's anonymous watchlist);
 *   both fall back to the market module's `featuredSymbols` when nothing is
 *   seeded; capped at 60 so the live path stays within three batches;
 * - `pools`: the `limit_up` / `strong` / `broken` pools, de-duplicated in that
 *   preference order and capped at 40 (two batches);
 * - `index`: the market module's 3-5 index codes.
 *
 * A failed pool never fails the request: the plan keeps the other pools and
 * carries a note naming what degraded.
 */
async function resolveTreemapUniverse(
  db: Db,
  cache: TtlCache,
  universe: TreemapUniverse,
  client: MarketBoardDatasourceClient,
  userId?: string,
): Promise<UniversePlan> {
  const definition = getMarketDefinition("cn");
  if (universe === "index") {
    return { symbols: definition.indexSymbols.slice(0, INDEX_MAX_SYMBOLS), names: new Map() };
  }

  if (universe === "watchlist") {
    const userSymbols =
      userId === undefined
        ? undefined
        : dedupe(
            (
              await cache.wrap(`watchlist:user:${userId}`, FEATURED_TTL_MS, () =>
                getUserWatchlists(db, userId),
              )
            ).flatMap((watchlist) => watchlist.symbols),
          );
    const featured =
      userSymbols === undefined || userSymbols.length === 0
        ? await cache.wrap("watchlist:featured:cn", FEATURED_TTL_MS, () =>
            getFeaturedWatchlist(db, "cn"),
          )
        : undefined;
    const raw = dedupe(
      userSymbols !== undefined && userSymbols.length > 0
        ? userSymbols
        : (featured?.symbols ?? definition.featuredSymbols),
    );
    const symbols = raw.slice(0, WATCHLIST_MAX_SYMBOLS);
    return {
      symbols,
      names: new Map(),
      ...(raw.length === symbols.length
        ? {}
        : {
            note: `Watchlist capped at ${WATCHLIST_MAX_SYMBOLS} symbols for the live treemap.`,
          }),
    };
  }

  const symbols: string[] = [];
  const names = new Map<string, string>();
  const failures: string[] = [];
  const date = exchangeToday();
  for (const pool of TREEMAP_POOLS) {
    try {
      const run = await client.run(
        POOL_CAPABILITY,
        { pool, date },
        { timeoutMs: DATASOURCE_TIMEOUT_MS },
      );
      const parsed = PoolRowsPayloadSchema.safeParse(run.data);
      if (!parsed.success) {
        failures.push(`The ${pool} pool payload failed validation.`);
        continue;
      }
      for (const row of parsed.data.rows) {
        if (!names.has(row.symbol)) names.set(row.symbol, row.name);
        symbols.push(row.symbol);
      }
    } catch (error) {
      failures.push(`${datasourceNote(`The ${pool} pool`, error)}.`);
    }
  }

  const unique = dedupe(symbols);
  const capped = unique.slice(0, POOLS_MAX_SYMBOLS);
  const notes = [
    ...failures,
    ...(unique.length > capped.length
      ? [`Pools capped at ${POOLS_MAX_SYMBOLS} symbols for the live treemap.`]
      : []),
  ];
  return {
    symbols: capped,
    names,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
}

export interface TreemapOptions {
  universe: TreemapUniverse;
  limit: number;
  /**
   * Session user, when signed in: the `watchlist` universe then uses that
   * user's own lists instead of the featured (anonymous) watchlist.
   */
  userId?: string;
}

/**
 * Build the sector treemap.
 *
 * Assembly is deliberately tolerant: each universe symbol becomes a tile when
 * it has **either** a live quote or a stored daily close; the remainder is
 * counted in `skipped` instead of being emitted as a zero tile. Tiles are then
 * sorted by weight, truncated to `limit`, grouped by sector and the groups are
 * ordered by their summed weight (a stable, layout-ready result).
 */
export async function buildTreemap(
  db: Db,
  cache: TtlCache,
  options: TreemapOptions,
  client: MarketBoardDatasourceClient = resolveMarketBoardDatasourceClient(),
): Promise<MarketTreemapBlock> {
  const plan = await resolveTreemapUniverse(db, cache, options.universe, client, options.userId);
  if (plan.symbols.length === 0) {
    return {
      status: "unavailable",
      note: `No symbol could be resolved for the ${options.universe} universe${plan.note === undefined ? "" : ` (${plan.note})`}.`,
    };
  }

  const summaries = await getSummaries(db, cache, "cn");
  const bySymbol = new Map(summaries.map((summary) => [summary.symbol, summary]));
  const definition = getMarketDefinition("cn");
  const indexSymbols = new Set<string>([
    ...definition.indexSymbols,
    ...summaries
      .filter((summary) => summary.assetClass === "index")
      .map((summary) => summary.symbol),
  ]);
  // Only ask the live feeds for symbols we can actually render (a catalog row
  // or a pool-provided name); a batch slot spent on an unidentifiable code
  // would be quota spent on a tile that can never be emitted.
  const identifiable = plan.symbols.filter(
    (symbol) => bySymbol.has(symbol) || plan.names.has(symbol),
  );
  const wantedIndex = identifiable.filter((symbol) => indexSymbols.has(symbol));
  const wantedStocks = identifiable.filter((symbol) => !indexSymbols.has(symbol));

  const [batchQuotes, indexQuotes] = await Promise.all([
    wantedStocks.length === 0
      ? Promise.resolve(new Map<string, LiveTileQuote>())
      : loadBatchQuotes(client, wantedStocks),
    wantedIndex.length === 0
      ? Promise.resolve(new Map<string, LiveTileQuote>())
      : loadIndexQuotes(client, wantedIndex),
  ]);

  const tiles: MarketTreemapNode[] = [];
  let skipped = 0;
  let liveTiles = 0;
  let cachedTiles = 0;
  let freshestPrint: string | undefined;
  let newestStored: string | undefined;

  for (const symbol of plan.symbols) {
    const summary = bySymbol.get(symbol);
    const name = summary?.name ?? plan.names.get(symbol);
    // A tile without a name has no identity to render: fall back to the pool
    // row's vendor name when there is one, otherwise count it as skipped.
    if (name === undefined) {
      skipped += 1;
      continue;
    }
    const isIndex = indexSymbols.has(symbol);
    const live = isIndex ? indexQuotes.get(symbol) : batchQuotes.get(symbol);

    if (live !== undefined) {
      liveTiles += 1;
      freshestPrint = laterIso(freshestPrint, live.time);
      tiles.push({
        symbol,
        name,
        sector: sectorOf(summary),
        price: live.price,
        changePercent: live.changePercent,
        ...(live.amount === undefined ? {} : { amount: live.amount }),
        weight: weightOf(live.changePercent, live.amount),
        ...(isIndex ? { isIndex: true } : {}),
      });
      continue;
    }

    // Fallback: the newest stored daily close pair. A summary with no usable
    // bar (price 0 / empty sparkline) is not a tile, because emitting it would
    // paint a fake "unchanged" rectangle.
    if (summary !== undefined && summary.quote.price > 0 && summary.sparkline.length > 0) {
      cachedTiles += 1;
      newestStored = laterIso(newestStored, summary.quote.updatedAt);
      tiles.push({
        symbol,
        name,
        sector: sectorOf(summary),
        price: summary.quote.price,
        changePercent: summary.quote.changePercent,
        weight: weightOf(summary.quote.changePercent, undefined),
        cached: true,
        ...(isIndex ? { isIndex: true } : {}),
      });
      continue;
    }

    skipped += 1;
  }

  if (tiles.length === 0) {
    return {
      status: "unavailable",
      note: `No treemap tile could be built for the ${options.universe} universe: no live quote and no stored daily close${plan.note === undefined ? "" : ` (${plan.note})`}.`,
    };
  }

  const ordered = [...tiles]
    .sort((left, right) => right.weight - left.weight || left.symbol.localeCompare(right.symbol))
    .slice(0, options.limit);
  const grouped = new Map<string, MarketTreemapNode[]>();
  for (const tile of ordered) {
    const bucket = grouped.get(tile.sector);
    if (bucket === undefined) grouped.set(tile.sector, [tile]);
    else bucket.push(tile);
  }
  const groups: MarketTreemapGroup[] = [...grouped.entries()]
    .map(([sector, nodes]) => ({
      sector,
      weight: nodes.reduce((total, node) => total + node.weight, 0),
      nodes: [...nodes].sort(
        (left, right) => right.weight - left.weight || left.symbol.localeCompare(right.symbol),
      ),
    }))
    .sort((left, right) => right.weight - left.weight || left.sector.localeCompare(right.sector));

  const source = liveTiles > 0 ? "live" : "cached";
  // Normalise the vendor clock to UTC on the wire: the value is the same
  // instant, but every other freshness field in the API is ISO-Z.
  const liveAsOf = freshestPrint === undefined ? undefined : new Date(freshestPrint).toISOString();
  const storedDate = newestStored?.slice(0, 10);
  const blockNotes: string[] = [];
  if (source === "cached") {
    blockNotes.push(
      `Realtime quotes unavailable; the treemap uses stored daily closes${storedDate === undefined ? "" : ` (data through ${storedDate})`}.`,
    );
  }
  if (skipped > 0) {
    blockNotes.push(
      `${skipped} requested symbol(s) had neither a live quote nor a stored daily close.`,
    );
  }
  if (plan.note !== undefined) blockNotes.push(plan.note);

  return {
    status: "ok",
    data: {
      // Live: the vendor print clock. Cached: the newest stored bar date — the
      // actual data date, explicitly not the request clock.
      asOf:
        source === "live"
          ? (liveAsOf ?? new Date().toISOString())
          : (newestStored ?? new Date().toISOString()),
      universe: options.universe,
      source,
      groups,
      ...(skipped === 0 ? {} : { skipped }),
      ...(cachedTiles === 0 || liveTiles === 0
        ? {}
        : {
            note: `${cachedTiles} of ${tiles.length} tile(s) fell back to stored daily closes${storedDate === undefined ? "" : ` (data through ${storedDate})`}.`,
          }),
    },
    ...(blockNotes.length === 0 ? {} : { note: blockNotes.join(" ") }),
  };
}

/** 2s-cached treemap loader (the route adds `Cache-Control: public, max-age=2`). */
export function getTreemap(
  db: Db,
  cache: TtlCache,
  options: TreemapOptions,
  client: MarketBoardDatasourceClient = resolveMarketBoardDatasourceClient(),
): Promise<MarketTreemapBlock> {
  // A signed-in user's watchlist must not be served to anyone else: the cache
  // key carries the session user for the watchlist universe.
  const key = `market:treemap:cn:${options.universe}:${options.limit}:${options.userId ?? "anon"}`;
  return cache.wrap(key, TREEMAP_CACHE_MS, () => buildTreemap(db, cache, options, client));
}

/* ------------------------------------------------------------------ */
/* Sparkline                                                           */
/* ------------------------------------------------------------------ */

export interface SparklineOptions {
  /** Canonical (trimmed, upper-cased, de-duplicated) platform symbols. */
  symbols: string[];
  /** Points per series (1-60); the newest N daily closes are returned. */
  points: number;
}

/**
 * Read the newest `points` daily closes per symbol from storage.
 *
 * Only the database is touched: no datasource, no network. Symbols are
 * resolved in one catalog query (`resolveUniverse`) and then read in request
 * order, so the response order is the caller's order (a chart strip does not
 * jump when a symbol is appended). A symbol with no stored bar is listed in
 * `missing` instead of being returned as an empty series.
 */
export async function buildSparkline(
  db: Db,
  options: SparklineOptions,
): Promise<MarketSparklineBlock> {
  const { entries } = await resolveUniverse(db, options.symbols);
  const bySymbol = new Map(entries.map((entry) => [entry.symbol, entry]));
  const series: MarketSparklineSeries[] = [];
  const missing: string[] = [];

  for (const symbol of options.symbols) {
    const entry = bySymbol.get(symbol);
    if (entry === undefined) {
      missing.push(symbol);
      continue;
    }
    const candles = await getCandles(db, {
      instrumentId: entry.id,
      interval: "1d",
      limit: options.points,
    });
    const first = candles.at(0);
    const last = candles.at(-1);
    if (first === undefined || last === undefined) {
      missing.push(symbol);
      continue;
    }
    series.push({
      symbol,
      closes: candles.map((candle) => candle.close),
      from: first.time,
      to: last.time,
    });
  }

  if (series.length === 0) {
    return {
      status: "unavailable",
      note: "No stored daily close exists for the requested symbols; run an ingest to populate the candle store.",
    };
  }

  return {
    status: "ok",
    data: {
      series,
      ...(missing.length === 0 ? {} : { missing }),
    },
    ...(missing.length === 0
      ? {}
      : {
          note: `${missing.length} requested symbol(s) have no stored daily close (unknown instrument or not ingested yet).`,
        }),
  };
}

/** 60s-cached sparkline loader (the route adds `Cache-Control: public, max-age=60`). */
export function getSparkline(
  db: Db,
  cache: TtlCache,
  options: SparklineOptions,
): Promise<MarketSparklineBlock> {
  const key = `market:sparkline:${options.points}:${options.symbols.join(",")}`;
  return cache.wrap(key, SPARKLINE_CACHE_MS, () => buildSparkline(db, options));
}
