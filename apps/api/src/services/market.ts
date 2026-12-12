import {
  aggregateCandles,
  annualizedVolatility,
  type Candle,
  getMarketDefinition,
  getMarketSessionStatus,
  type InstrumentDetail,
  type InstrumentSummary,
  type Interval,
  type MarketBreadth,
  tail,
} from "@epoch/core";
import {
  createDatasourceClient,
  defaultVendorEnv,
  endpointRegistry,
  registerBuiltinEndpoints,
  resolveCapabilityChain,
  type VendorEnv,
} from "@epoch/datasource";
import {
  type Db,
  findInstrumentBySymbol,
  getCandles,
  getFeaturedWatchlist,
  listInstrumentSummaries,
} from "@epoch/db";
import type { MarketOverviewResponse } from "../contracts";
import { cacheKeys, type TtlCache } from "../lib/cache";
import { notFound } from "../lib/errors";

const SUMMARY_TTL_MS = 60_000;
const FEATURED_TTL_MS = 60_000;
/** Live index overlay TTL: refreshed in the background (stale-while-revalidate). */
const LIVE_INDICES_TTL_MS = 10_000;

/** Interface-layer capability serving the realtime A-share index snapshot. */
const INDEX_QUOTE_CAPABILITY = "index.quote.cn";
/** Per-symbol upstream deadline: a degraded overlay must not hang the dashboard. */
const INDEX_QUOTE_TIMEOUT_MS = 5_000;

/**
 * The slice of `DatasourceClient` the overview needs.
 *
 * Declared structurally like `routes/market.ts`, so tests inject a fake client
 * (no network) while a real `DatasourceClient` satisfies it without adaptation.
 */
export interface OverviewDatasourceClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

let defaultOverviewClient: OverviewDatasourceClient | null = null;

/**
 * Process-wide interface-layer client for the live index overlay.
 *
 * `registerBuiltinEndpoints()` is idempotent, so the lazy fallback is safe next
 * to the datasource routes that register the same catalog at import time.
 */
export function resolveOverviewDatasourceClient(): OverviewDatasourceClient {
  if (defaultOverviewClient === null) {
    registerBuiltinEndpoints();
    defaultOverviewClient = createDatasourceClient();
  }
  return defaultOverviewClient;
}

/** Test seam. `null` restores the lazy process-wide client. */
export function configureOverviewDatasourceClient(
  client: OverviewDatasourceClient | null = null,
): void {
  defaultOverviewClient = client;
}

/**
 * True when a **credential-backed** realtime index feed is configured.
 *
 * Only such a feed carries the vendor print clock (`time`), which is what makes
 * a quote "live" instead of "a number we happened to fetch". The public Tencent
 * line feed stays usable at the interface layer as the declared spare, but the
 * overview does not call it on its own: without a licence the dashboard keeps
 * its stored DB summaries (`live.indices = "cached"`) and makes **no network
 * request**, exactly like a missing-credential install behaved before this
 * overlay existed.
 */
export function hasLiveIndexSource(env: VendorEnv = defaultVendorEnv()): boolean {
  registerBuiltinEndpoints();
  const chain = resolveCapabilityChain(INDEX_QUOTE_CAPABILITY, { env });
  if (!chain.runnable || chain.primary === undefined) return false;
  return endpointRegistry.get(chain.primary)?.authRequired === true;
}

/** One realtime index quote as the overlay consumes it (normalised wire shape). */
export interface LiveIndexQuote {
  price: number;
  prevClose?: number;
  change?: number;
  changePercent?: number;
  open?: number;
  high?: number;
  low?: number;
  volume?: number;
  amount?: number;
  /** Vendor print clock, ISO-8601 with an offset; the freshness proof. */
  time: string;
}

export interface LiveIndexOverlay {
  indices: InstrumentSummary[];
  status: "live" | "cached" | "missing";
  /** Freshest print instant behind the rows (never the request clock when one exists). */
  asOf: string;
  staleSymbols?: string[];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
  const parsed = finiteNumber(value);
  return parsed === undefined || parsed < 0 ? undefined : parsed;
}

/** ISO instant → epoch ms, or `undefined` for a clock without a date/offset. */
function instantOf(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Freshest of two ISO instants, preserving the wire string of the winner. */
function laterIso(current: string | undefined, candidate: string | undefined): string | undefined {
  const currentMs = instantOf(current);
  const candidateMs = instantOf(candidate);
  if (candidateMs === undefined) return current;
  if (currentMs === undefined || candidateMs >= currentMs) return candidate;
  return current;
}

/**
 * Read one capability payload into the overlay shape.
 *
 * The capability's primary source (Biying) returns the full normalised quote;
 * its declared spare (Tencent) prints price/prevClose/open/high/low but **no
 * clock**, so a payload without a usable `time` is rejected here rather than
 * merged as if it were a realtime print.
 */
export function readLiveIndexQuote(
  data: unknown,
  symbol: string,
): { symbol: string; quote: LiveIndexQuote } | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const row = data as Record<string, unknown>;
  const price = nonNegative(row.price);
  if (price === undefined) return undefined;
  const time = typeof row.time === "string" ? row.time : undefined;
  if (instantOf(time) === undefined) return undefined;
  const quote: LiveIndexQuote = { price, time: time as string };
  const prevClose = nonNegative(row.prevClose);
  if (prevClose !== undefined) quote.prevClose = prevClose;
  const change = finiteNumber(row.change);
  if (change !== undefined) quote.change = change;
  const changePercent = finiteNumber(row.changePercent);
  if (changePercent !== undefined) quote.changePercent = changePercent;
  for (const field of ["open", "high", "low", "volume", "amount"] as const) {
    const value = nonNegative(row[field]);
    if (value !== undefined) quote[field] = value;
  }
  return { symbol, quote };
}

/**
 * Overlay one realtime quote on a stored index summary.
 *
 * Only the mutable `quote` block is replaced (price / previousClose / change /
 * changePercent / dayHigh / dayLow / volume / updatedAt); the instrument
 * identity, name and the DB-derived `sparkline` are preserved, because the
 * sparkline is a stored-candle series and the vendor snapshot has no history.
 * `updatedAt` becomes the vendor print clock, never the request time.
 */
export function mergeIndexQuote(
  summary: InstrumentSummary,
  quote: LiveIndexQuote,
): InstrumentSummary {
  const price = quote.price;
  const previousClose = quote.prevClose ?? summary.quote.previousClose;
  const change = quote.change ?? price - previousClose;
  const changePercent = quote.changePercent ?? (previousClose > 0 ? change / previousClose : 0);
  return {
    ...summary,
    quote: {
      price,
      previousClose,
      change,
      changePercent,
      dayHigh: quote.high ?? summary.quote.dayHigh,
      dayLow: quote.low ?? summary.quote.dayLow,
      volume: quote.volume ?? summary.quote.volume,
      updatedAt: quote.time,
    },
  };
}

/**
 * Fetch one quote per index symbol and overlay it on the stored summaries.
 *
 * A symbol whose quote is unavailable keeps its stored summary and is listed in
 * `staleSymbols` when other rows did refresh; a failure of the whole feed leaves
 * every row stored (`status: "cached"`). Nothing here throws: the dashboard must
 * not 5xx because a quote widget is down.
 */
export async function overlayLiveIndexQuotes(
  client: OverviewDatasourceClient,
  symbols: readonly string[],
  stored: readonly InstrumentSummary[],
): Promise<LiveIndexOverlay> {
  const storedBySymbol = new Map(stored.map((summary) => [summary.symbol, summary]));

  const quotes = new Map<string, LiveIndexQuote>();
  const results = await Promise.allSettled(
    symbols.map((symbol) =>
      client.run(INDEX_QUOTE_CAPABILITY, { symbol }, { timeoutMs: INDEX_QUOTE_TIMEOUT_MS }),
    ),
  );
  results.forEach((result, index) => {
    const symbol = symbols[index];
    if (symbol === undefined || result.status !== "fulfilled") return;
    const parsed = readLiveIndexQuote(result.value.data, symbol);
    if (parsed !== undefined) quotes.set(symbol, parsed.quote);
  });

  const indices: InstrumentSummary[] = [];
  const staleSymbols: string[] = [];
  let freshest: string | undefined;
  for (const symbol of symbols) {
    const summary = storedBySymbol.get(symbol);
    // A live quote without a stored row has no identity (name/exchange/sparkline)
    // to render: this layer never fabricates an InstrumentSummary.
    if (summary === undefined) continue;
    const quote = quotes.get(symbol);
    if (quote === undefined) {
      indices.push(summary);
      staleSymbols.push(symbol);
      continue;
    }
    indices.push(mergeIndexQuote(summary, quote));
    freshest = laterIso(freshest, quote.time);
  }

  const storedAsOf = laterIso(
    undefined,
    stored
      .map((summary) => summary.quote.updatedAt)
      .reduce<string | undefined>((latest, value) => laterIso(latest, value), undefined),
  );

  if (indices.length === 0) {
    // Nothing stored and nothing rendered: there is no index quote to date.
    return { indices, status: "missing", asOf: new Date().toISOString() };
  }
  if (freshest === undefined) {
    return {
      indices,
      status: "cached",
      asOf: storedAsOf ?? new Date().toISOString(),
    };
  }
  return {
    indices,
    status: "live",
    asOf: freshest,
    ...(staleSymbols.length === 0 ? {} : { staleSymbols }),
  };
}

export function getSummaries(
  db: Db,
  cache: TtlCache,
  market?: string,
): Promise<InstrumentSummary[]> {
  return cache.wrap(cacheKeys.summaries(market), SUMMARY_TTL_MS, () =>
    listInstrumentSummaries(db, market),
  );
}

export async function getOverview(
  db: Db,
  cache: TtlCache,
  market = "cn",
  client?: OverviewDatasourceClient,
): Promise<MarketOverviewResponse> {
  const definition = getMarketDefinition(market);
  const summaries = await getSummaries(db, cache, market);
  const featured = await cache.wrap(cacheKeys.featured(market), FEATURED_TTL_MS, () =>
    getFeaturedWatchlist(db, market),
  );

  const bySymbol = new Map(summaries.map((summary) => [summary.symbol, summary]));
  const tradable = summaries.filter((summary) => summary.assetClass !== "index");
  const ranked = [...tradable].sort((a, b) => b.quote.changePercent - a.quote.changePercent);
  const session = getMarketSessionStatus(market);
  const watchlistSymbols = featured?.symbols ?? definition.featuredSymbols;

  const storedIndices = definition.indexSymbols
    .map((symbol) => bySymbol.get(symbol))
    .filter((summary): summary is InstrumentSummary => summary != null);

  // The live overlay is A-share index data: other market modules keep their
  // stored summaries, and without a licensed realtime feed no network call is
  // made at all (the stored snapshot is the honest answer).
  const liveClient = client ?? (hasLiveIndexSource() ? resolveOverviewDatasourceClient() : null);
  // Stale-while-revalidate: the live index chain costs 0.5–1.2s **per index**
  // (the host governor serialises requests to one upstream), so awaiting it made
  // the dashboard's first paint pay ~4s. The stored snapshot answers immediately
  // — clearly labelled `cached` with its real timestamp — and the live overlay is
  // refreshed in the background for the next request.
  const overlayKey = cacheKeys.liveIndices(market);
  const storedOverlay: LiveIndexOverlay = {
    indices: storedIndices,
    status: storedIndices.length === 0 ? ("missing" as const) : ("cached" as const),
    asOf:
      storedIndices
        .map((summary) => summary.quote.updatedAt)
        .reduce<string | undefined>((latest, value) => laterIso(latest, value), undefined) ??
      new Date().toISOString(),
  };
  const computeOverlay = (): Promise<LiveIndexOverlay> =>
    liveClient === null
      ? Promise.resolve(storedOverlay)
      : overlayLiveIndexQuotes(liveClient, definition.indexSymbols, storedIndices);

  let overlay: LiveIndexOverlay;
  const cachedOverlay = cache.get<LiveIndexOverlay>(overlayKey);
  if (cachedOverlay !== undefined) {
    overlay = cachedOverlay;
    // Refresh only when the entry is near expiry: refreshing on every request
    // would multiply the vendor cost by the request rate for no extra freshness.
    const remaining = cache.remainingMs(overlayKey) ?? 0;
    if (liveClient !== null && remaining < LIVE_INDICES_TTL_MS / 3) {
      void computeOverlay()
        .then((value) => cache.set(overlayKey, value, LIVE_INDICES_TTL_MS))
        .catch(() => {});
    }
  } else {
    overlay = storedOverlay;
    void computeOverlay()
      .then((value) => cache.set(overlayKey, value, LIVE_INDICES_TTL_MS))
      .catch(() => {});
  }

  return {
    asOf: overlay.asOf,
    market,
    session: {
      status: session.status,
      label: session.label,
      nextEventAt: session.nextEventAt,
    },
    indices: overlay.indices,
    watchlist: watchlistSymbols
      .map((symbol) => bySymbol.get(symbol))
      .filter((summary): summary is InstrumentSummary => summary != null),
    movers: {
      gainers: ranked.slice(0, 5),
      losers: ranked.slice(-5).reverse(),
    },
    breadth: computeBreadth(tradable),
    totals: {
      trackedInstruments: summaries.length,
      totalVolume: summaries.reduce((total, summary) => total + summary.quote.volume, 0),
    },
    live: {
      indices: overlay.status,
      asOf: overlay.asOf,
      ...(overlay.staleSymbols === undefined ? {} : { staleSymbols: overlay.staleSymbols }),
    },
  };
}

/** Market a platform symbol belongs to, by its exchange suffix. */
export function marketOfSymbol(symbol: string): string | undefined {
  const suffix = symbol.trim().toUpperCase().slice(-2);
  if (suffix === "SH" || suffix === "SZ" || suffix === "BJ") return "cn";
  if (suffix === "HK") return "hk";
  if (suffix === "US") return "us";
  return undefined;
}

export async function getInstrumentDetail(
  db: Db,
  cache: TtlCache,
  symbol: string,
): Promise<InstrumentDetail> {
  const summaries = await getSummaries(db, cache, marketOfSymbol(symbol));
  const summary = summaries.find((item) => item.symbol === symbol);
  if (!summary) throw notFound(`Unknown instrument "${symbol}"`);

  const row = await findInstrumentBySymbol(db, symbol);
  const candles = await getCandles(db, {
    instrumentId: summary.id,
    interval: "1d",
    limit: 400,
  });
  const latest = candles.at(-1);
  const closes = candles.map((candle) => candle.close);
  const trailingYear = closes.slice(-252);
  const trailingMonth = candles.slice(-30);

  const yearStart = new Date().getUTCFullYear();
  const firstOfYear = candles.find(
    (candle) => new Date(candle.time).getUTCFullYear() === yearStart,
  );
  const ytdBase = firstOfYear?.open ?? latest?.open ?? summary.quote.price;

  return {
    ...summary,
    stats: {
      open: latest?.open ?? summary.quote.price,
      high: latest?.high ?? summary.quote.price,
      low: latest?.low ?? summary.quote.price,
      previousClose: summary.quote.previousClose,
      // No trailing bars is not "the 52-week range is the last price": it is
      // unknown, and the UI must say 暂无 instead of printing a fake range.
      fiftyTwoWeekHigh: trailingYear.length > 0 ? Math.max(...trailingYear) : null,
      fiftyTwoWeekLow: trailingYear.length > 0 ? Math.min(...trailingYear) : null,
      averageVolume30d:
        trailingMonth.length > 0
          ? trailingMonth.reduce((total, candle) => total + candle.volume, 0) / trailingMonth.length
          : 0,
      marketCap:
        summary.sharesOutstanding == null ? null : summary.sharesOutstanding * summary.quote.price,
      volatility30d: closes.length > 1 ? annualizedVolatility(closes.slice(-31)) : null,
      changeYtd: ytdBase === 0 ? null : summary.quote.price / ytdBase - 1,
    },
    description: row?.description ?? null,
  };
}

/**
 * Reads a series from storage. Weekly and monthly views are derived on the fly
 * from daily bars — cheaper than maintaining three materialised resolutions and
 * always internally consistent.
 */
/** One daily bar as the interface layer normalises it. */
interface VendorDailyBar {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Capability serving daily history; the chain picks the configured vendor. */
const DAILY_CAPABILITY = "equity.daily.cn";
/**
 * 全市场覆盖：未入库标的的日线从接口层取。
 *
 * 本地 `instruments` 只有 296 只，但用户可能打开任意 A 股代码。这条路径让个股页
 * 对**任意有代码的标的**都能画图：不写库、不改标的池，只在这次请求里取一段日线。
 * 失败返回 `null`，由调用方决定是 404 还是降级。
 */
async function readVendorDailyBars(
  symbol: string,
  client: OverviewDatasourceClient | undefined,
): Promise<VendorDailyBar[] | null> {
  const resolved = client ?? resolveOverviewDatasourceClient();
  try {
    const run = await resolved.run(DAILY_CAPABILITY, { symbol, limit: 300 }, { timeoutMs: 20_000 });
    const payload = run.data as { bars?: unknown } | null;
    const bars = Array.isArray(payload?.bars) ? payload.bars : [];
    const parsed: VendorDailyBar[] = [];
    for (const raw of bars) {
      if (typeof raw !== "object" || raw === null) continue;
      const row = raw as Record<string, unknown>;
      const time = typeof row.date === "string" ? row.date : undefined;
      const number = (value: unknown): number | undefined =>
        typeof value === "number" && Number.isFinite(value) ? value : undefined;
      const open = number(row.open);
      const high = number(row.high);
      const low = number(row.low);
      const close = number(row.close);
      const volume = number(row.volume);
      if (time === undefined || open === undefined || high === undefined || low === undefined) {
        continue;
      }
      if (close === undefined || volume === undefined) continue;
      parsed.push({ time, open, high, low, close, volume });
    }
    return parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function toCandles(bars: readonly VendorDailyBar[]): Candle[] {
  return bars.map((bar) => ({
    time: `${bar.time}T00:00:00.000Z`,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  }));
}

export interface CandleSeriesDeps {
  /** Injectable interface-layer client (tests); defaults to the process client. */
  client?: OverviewDatasourceClient;
}

/**
 * 日线序列：本地库优先，未入库标的回退到接口层。
 *
 * 覆盖全市场是本轮的产品要求：`instruments` 只登记了 296 只，但个股页对任意
 * A 股代码都要能画图。库里有该标的 → 走原路径（快、离线可用）；库里没有 →
 * 从 `equity.daily.cn`（必盈优先的降级链）取一段日线，**不写库**，只服务本次
 * 请求。周/月线同样由这段日线聚合，口径与库内路径一致。
 *
 * 两条路径都拿不到 bar 时才是 404 —— 未知代码与「暂无可取数据」是同一件事。
 */
export async function getCandleSeries(
  db: Db,
  symbol: string,
  interval: Interval,
  limit: number,
  deps: CandleSeriesDeps = {},
): Promise<Candle[]> {
  const instrument = await findInstrumentBySymbol(db, symbol);
  if (instrument) {
    if (interval === "1w" || interval === "1M") {
      const daily = await getCandles(db, {
        instrumentId: instrument.id,
        interval: "1d",
        limit: 2_000,
      });
      return tail(aggregateCandles(daily, interval), limit);
    }
    return getCandles(db, {
      instrumentId: instrument.id,
      interval,
      limit,
    });
  }

  const vendorBars = await readVendorDailyBars(symbol, deps.client);
  if (vendorBars === null) throw notFound(`Unknown instrument "${symbol}"`);
  const daily = toCandles(vendorBars);
  if (interval === "1w" || interval === "1M") {
    return tail(aggregateCandles(daily, interval), limit);
  }
  return tail(daily, limit);
}

function computeBreadth(summaries: readonly InstrumentSummary[]): MarketBreadth {
  let advancing = 0;
  let declining = 0;
  let unchanged = 0;
  for (const summary of summaries) {
    if (summary.quote.changePercent > 0) advancing += 1;
    else if (summary.quote.changePercent < 0) declining += 1;
    else unchanged += 1;
  }
  return {
    advancing,
    declining,
    unchanged,
    advanceDeclineRatio: declining === 0 ? advancing : advancing / declining,
  };
}
