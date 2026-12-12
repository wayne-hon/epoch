import type { DailyReview, Interval, UpsertDailyReviewInput } from "@epoch/core";
import { queryOptions } from "@tanstack/react-query";
import { API_URL, ApiClientError, apiError, client } from "./api";
import { MAX_BATCH_SYMBOLS, parseQuotes, type QuotesResponse } from "./live";

const marketsQuery = queryOptions({
  queryKey: ["markets"],
  queryFn: async () => {
    const response = await client.api.v1.markets.$get();
    if (!response.ok) throw await apiError(response);
    return response.json();
  },
  staleTime: 60_000,
});

/**
 * Options shared by every market query that can be live-polled.
 *
 * `enabled` gates the first read (a closed market still needs yesterday's
 * close), while `refetchInterval` carries the session-aware cadence computed by
 * `useLivePolling` — `false` outside a live session and while the tab is hidden,
 * so no timer is ever scheduled where nothing can change.
 */
interface LiveQueryOptions {
  enabled?: boolean;
  refetchInterval?: number | false;
}

const overviewQuery = (market = "cn", options?: LiveQueryOptions) =>
  queryOptions({
    queryKey: ["market", "overview", market],
    queryFn: async () => {
      const response = await client.api.v1.market.overview.$get({ query: { market } });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 15_000,
    // The default stays at 30 s for the non-live readers (`/daily`); the live
    // screens pass an explicit cadence through `useLivePolling`.
    refetchInterval: options?.refetchInterval ?? 30_000,
    enabled: options?.enabled ?? true,
  });

/**
 * One row of the derived limit-up board. `changePct` and `limitPct` are ratios
 * (`0.1` = +10%); `turnover` is absent when the source only carries daily bars.
 */
export interface MarketBoardRow {
  symbol: string;
  name: string;
  price: number;
  changePct: number;
  limitPct: number;
  limitPrice: number;
  consecutive: number;
  turnover?: number;
}

/** Derived limit-up / near-limit / broken-board snapshot for one trading day. */
export interface MarketBoardsSnapshot {
  asOf: string;
  tradingDate: string;
  universe: number;
  limitUp: MarketBoardRow[];
  nearLimit: MarketBoardRow[];
  broken: MarketBoardRow[];
}

/**
 * `ok` or `unavailable` is part of the answer, exactly like the intraday tape:
 * the board snapshot is derived from stored daily bars, so "endpoint not
 * deployed" and "no bars" are normal states that the cockpit renders as
 * 暂不可用 instead of turning the whole page into an error.
 */
export type MarketBoardsResponse =
  | { status: "ok"; data: MarketBoardsSnapshot }
  | { status: "unavailable"; note: string };

/**
 * Limit-up / streak snapshot (`GET /api/v1/market/boards`).
 *
 * A missing route (deploy skew) or a network hiccup never throws: both become
 * `unavailable` so the index strip and the page frame stay usable.
 */
const marketBoardsQuery = (market = "cn", options?: LiveQueryOptions) =>
  queryOptions({
    queryKey: ["market", "boards", market],
    queryFn: async (): Promise<MarketBoardsResponse> => {
      try {
        const response = await client.api.v1.market.boards.$get({ query: { market } });
        if (!response.ok) return { status: "unavailable", note: `HTTP ${response.status}` };
        return { status: "ok", data: await response.json() };
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: 60_000,
    // One retry smooths a transient blip; a missing route stays unavailable.
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

/* -------------------------------------------------------------------------- */
/* Market pools (limit-up / broken / strong)                                   */
/* -------------------------------------------------------------------------- */

/** Pool names exposed by `GET /api/v1/market/pools`. */
export type MarketPoolKey = "limit_up" | "limit_down" | "strong" | "new" | "broken";

/**
 * One normalised pool row.
 *
 * `changePercent` and `turnoverRate` are ratios (`0.1004` = +10.04%), `amount`
 * and `sealAmount` are CNY, and the seal clocks are exchange-local `HH:MM:SS`.
 * Every field after `turnoverRate` is optional because the vendor publishes it
 * only for some pools — the cockpit hides a column when no row carries it.
 */
export interface MarketPoolRow {
  symbol: string;
  name: string;
  price: number;
  changePercent: number;
  amount?: number;
  turnoverRate?: number;
  boardCount?: number;
  firstSealTime?: string;
  lastSealTime?: string;
  sealAmount?: number;
  brokenCount?: number;
  reason?: string;
}

/** Payload of one successful pool read. */
export interface MarketPoolsData {
  pool: MarketPoolKey;
  /** Trading day the pool belongs to, `YYYY-MM-DD`. */
  date: string;
  rows: MarketPoolRow[];
}

/**
 * Degradable pool block, exactly like the board snapshot: a non-trading date,
 * an empty pool or an upstream outage is `unavailable` with a diagnostic note,
 * never an error the whole page has to recover from.
 */
export type MarketPoolsResponse =
  | { status: "ok"; data: MarketPoolsData }
  | { status: "unavailable"; note: string; notDeployed?: boolean };

const MARKET_POOL_KEYS: readonly MarketPoolKey[] = [
  "limit_up",
  "limit_down",
  "strong",
  "new",
  "broken",
];

function isMarketPoolKey(value: unknown): value is MarketPoolKey {
  return typeof value === "string" && (MARKET_POOL_KEYS as readonly string[]).includes(value);
}

function poolNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function poolNonNegative(value: unknown): number | null {
  const parsed = poolNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function poolClock(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{2}:\d{2}:\d{2}$/.test(value) ? value : undefined;
}

function parseMarketPoolRow(value: unknown): MarketPoolRow | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol : null;
  const name = typeof value.name === "string" ? value.name : null;
  const price = poolNumber(value.price);
  const changePercent = poolNumber(value.changePercent);
  if (!symbol || !name || price === null || price <= 0 || changePercent === null) return null;

  const row: MarketPoolRow = { symbol, name, price, changePercent };
  const amount = poolNonNegative(value.amount);
  if (amount !== null) row.amount = amount;
  const turnoverRate = poolNonNegative(value.turnoverRate);
  if (turnoverRate !== null) row.turnoverRate = turnoverRate;
  const boardCount = poolNonNegative(value.boardCount);
  if (boardCount !== null) row.boardCount = Math.round(boardCount);
  const firstSealTime = poolClock(value.firstSealTime);
  if (firstSealTime) row.firstSealTime = firstSealTime;
  const lastSealTime = poolClock(value.lastSealTime);
  if (lastSealTime) row.lastSealTime = lastSealTime;
  const sealAmount = poolNonNegative(value.sealAmount);
  if (sealAmount !== null) row.sealAmount = sealAmount;
  const brokenCount = poolNonNegative(value.brokenCount);
  if (brokenCount !== null) row.brokenCount = Math.round(brokenCount);
  if (typeof value.reason === "string" && value.reason.length > 0) row.reason = value.reason;
  return row;
}

/**
 * Parses the pool payload defensively.
 *
 * The route is deployed independently of the web app, so it is read through
 * plain `fetch`; a malformed body or an undeployed route becomes an
 * `unavailable` block with a note instead of a thrown error. One malformed row
 * is dropped rather than failing the whole pool.
 */
export function parseMarketPools(payload: unknown): MarketPoolsResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed pools payload." };
  if (payload.status === "unavailable") {
    return {
      status: "unavailable",
      note: typeof payload.note === "string" ? payload.note : "Pool unavailable.",
    };
  }
  if (payload.status !== "ok" || !isRecord(payload.data) || !Array.isArray(payload.data.rows)) {
    return { status: "unavailable", note: "Malformed pools payload." };
  }
  const pool = isMarketPoolKey(payload.data.pool) ? payload.data.pool : "limit_up";
  const date = typeof payload.data.date === "string" ? payload.data.date : "";
  const rows: MarketPoolRow[] = [];
  for (const entry of payload.data.rows) {
    const parsed = parseMarketPoolRow(entry);
    if (parsed) rows.push(parsed);
  }
  return { status: "ok", data: { pool, date, rows } };
}

/**
 * One day's pool (`GET /api/v1/market/pools?pool=&date=`).
 *
 * `date` is omitted to ask for today (Asia/Shanghai) and supplied for a
 * historical view. The server caches each pool for 60 s, so the client cadence
 * is 30 s and a stale read is still a hot read. An endpoint that is not deployed
 * (404) is flagged `notDeployed` so the cockpit can fall back to its derived
 * board snapshot with a visible source label rather than an error card.
 */
const marketPoolsQuery = (pool: MarketPoolKey, date?: string | null, options?: LiveQueryOptions) =>
  queryOptions({
    queryKey: ["market", "pools", pool, date ?? "today"],
    queryFn: async (): Promise<MarketPoolsResponse> => {
      try {
        const params = new URLSearchParams({ pool });
        if (date) params.set("date", date);
        const response = await fetch(`${API_URL}/api/v1/market/pools?${params.toString()}`, {
          credentials: "include",
        });
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseMarketPools(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    // Matches the server's 60 s cache: a shorter client TTL only refetches the
    // same cached block, and the caller's 30 s polling cadence keeps it warm.
    staleTime: 60_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

export interface InstrumentCatalogRow {
  symbol: string;
  name: string;
  market: string;
  exchange: string;
  currency: string;
  assetClass: string;
  board: string | null;
}

/** Quote-less catalog (funds/futures): paged, searchable, separate from the summary list. */
export const instrumentCatalogQuery = (input: {
  market?: string;
  assetClass: string;
  q?: string;
  limit?: number;
}) =>
  queryOptions({
    queryKey: [
      "instrument-catalog",
      input.market ?? "all",
      input.assetClass,
      input.q ?? "",
      input.limit ?? 200,
    ],
    queryFn: async () => {
      const params = new URLSearchParams({
        assetClass: input.assetClass,
        limit: String(input.limit ?? 200),
      });
      if (input.market !== undefined && input.market !== "all") params.set("market", input.market);
      if (input.q !== undefined && input.q.trim().length > 0) params.set("q", input.q.trim());
      const response = await fetch(`${API_URL}/api/v1/instruments/catalog?${params.toString()}`, {
        cache: "no-store",
      });
      if (!response.ok) throw await apiError(response);
      return (await response.json()) as {
        total: number;
        instruments: InstrumentCatalogRow[];
      };
    },
    staleTime: 60_000,
  });

const instrumentsQuery = (query?: {
  q?: string;
  assetClass?: string;
  market?: string;
  limit?: number;
}) =>
  queryOptions({
    queryKey: [
      "instruments",
      query?.market ?? "cn",
      query?.q ?? "",
      query?.assetClass ?? "all",
      query?.limit ?? 200,
    ],
    queryFn: async () => {
      const response = await client.api.v1.instruments.$get({
        query: {
          ...(query?.q ? { q: query.q } : {}),
          ...(query?.assetClass ? { assetClass: query.assetClass as never } : {}),
          market: query?.market ?? "cn",
          limit: query?.limit ?? 200,
        },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
  });

const instrumentQuery = (symbol: string) =>
  queryOptions({
    queryKey: ["instrument", symbol],
    queryFn: async () => {
      const response = await client.api.v1.instruments[":symbol"].$get({ param: { symbol } });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 20_000,
  });

/**
 * Aggregated instrument profile: quote, history, stats and announcements.
 *
 * Every block carries its own `status`, so one failing upstream (or an endpoint
 * that is not deployed yet) degrades a single section instead of the page. One
 * retry keeps a transient upstream blip from painting "unavailable" forever.
 */
const instrumentProfileQuery = (symbol: string, options?: LiveQueryOptions) =>
  queryOptions({
    queryKey: ["instrument", symbol, "profile"],
    queryFn: async () => {
      const response = await client.api.v1.instruments[":symbol"].profile.$get({
        param: { symbol },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 15_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    // Used by the symbol header only as the fallback when the batch-quote route
    // is not deployed yet: one symbol, one request per tick.
    refetchInterval: options?.refetchInterval ?? false,
  });

const candlesQuery = (symbol: string, interval: Interval, limit = 420) =>
  queryOptions({
    queryKey: ["candles", symbol, interval, limit],
    queryFn: async () => {
      const response = await client.api.v1.instruments[":symbol"].candles.$get({
        param: { symbol },
        query: { interval, limit },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 30_000,
  });

const indicatorsQuery = (symbol: string, interval: Interval, limit = 320) =>
  queryOptions({
    queryKey: ["indicators", symbol, interval, limit],
    queryFn: async () => {
      const response = await client.api.v1.instruments[":symbol"].indicators.$get({
        param: { symbol },
        query: { interval, limit },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 30_000,
  });

/**
 * Today's intraday tape for an A-share symbol
 * (`GET /api/v1/instruments/{symbol}/intraday`).
 *
 * The endpoint is deliberately degradable: `status: "unavailable"` with a
 * diagnostic `note` is a normal answer (vendor down, endpoint not deployed,
 * symbol suspended), not an HTTP error. The chart tab renders that as
 * "今日分时暂不可用" while the daily candles stay usable.
 *
 * `time` is the exchange clock as printed by the vendor (`"HH:MM"`, Asia/
 * Shanghai) — *not* an ISO timestamp. The chart deliberately keeps it as a
 * clock label so a lunch break never becomes a horizontal gap.
 */
export interface IntradayPoint {
  time: string;
  price: number;
  avgPrice?: number;
  /** Shares (股), already normalised by the API from the vendor's 手. */
  volume: number;
  /** Turnover in CNY (元), when the vendor prints it. */
  amount?: number;
}

export interface IntradayData {
  symbol: string;
  name?: string;
  /** Trading day of the tape, `YYYY-MM-DD`. */
  date: string;
  /** Yesterday's close: the flat baseline for the price line and the % change. */
  prevClose?: number;
  /**
   * Persisted auction prints for the same day (from the daily capture job).
   * Absent when that day has not been captured — the chart then shows no auction
   * reference lines rather than an invented price.
   */
  auction?: {
    date: string;
    source: string;
    /** 竞价窗口内的实时值（随 15s 轮询刷新）；落库后缺省。 */
    live?: boolean;
    open?: {
      time: string;
      price: number;
      volume: number;
      /** 09:15–09:25 indicative sequence (cumulative capacity, not per-minute volume). */
      curve?: Array<{ time: string; price: number; volume: number }>;
      /** 竞价盘口采样（买一/卖一 = 未匹配余量）；没有采样的日期缺省。 */
      book?: Array<{
        at: string;
        bid1Price?: number;
        bid1Volume?: number;
        ask1Price?: number;
        ask1Volume?: number;
      }>;
    };
    close?: {
      time: string;
      price: number;
      volume: number;
      book?: Array<{
        at: string;
        bid1Price?: number;
        bid1Volume?: number;
        ask1Price?: number;
        ask1Volume?: number;
      }>;
    };
  };
  points: IntradayPoint[];
}

export interface IntradayResponse {
  status: "ok" | "unavailable";
  data?: IntradayData;
  note?: string;
}

/** Minute-bar periods the API supports. Historical 1-minute bars are not offered. */
export type MinuteBarInterval = "5m" | "15m" | "30m" | "60m";

export interface MinuteBar {
  /** ISO-8601 (offset) timestamp of the bar's open, as stored by the API. */
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount?: number;
}

export interface MinuteBarsData {
  symbol: string;
  interval: MinuteBarInterval;
  bars: MinuteBar[];
}

export interface MinuteBarsResponse {
  status: "ok" | "unavailable";
  data?: MinuteBarsData;
  note?: string;
}

/**
 * Today's intraday tape. `staleTime` is 5 s because the line is the closest
 * thing to a live chart on the page; the query only runs while the 分时 tab is
 * showing today, so it never polls in the background.
 */
const intradayQuery = (symbol: string, options?: LiveQueryOptions) =>
  queryOptions({
    queryKey: ["instrument", symbol, "intraday"],
    queryFn: async (): Promise<IntradayResponse> => {
      const response = await client.api.v1.instruments[":symbol"].intraday.$get({
        param: { symbol },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 5_000,
    // A missing/unavailable function is the expected state while the endpoint
    // rolls out; one retry keeps a transient blip from sticking forever.
    retry: 1,
    enabled: options?.enabled ?? true,
    // 15 s while the tape is live; the chart appends onto its existing series.
    refetchInterval: options?.refetchInterval ?? false,
  });

/**
 * Recent minute bars (`GET /api/v1/instruments/{symbol}/minute-bars`).
 *
 * 5-minute bars reach back a few trading days (the vendor's `datalen` cap); the
 * UI never promises 1-minute history. `staleTime` is 30 s, matching the daily
 * candle series.
 */
const minuteBarsQuery = (
  symbol: string,
  interval: MinuteBarInterval = "5m",
  limit = 240,
  options?: LiveQueryOptions,
) =>
  queryOptions({
    queryKey: ["instrument", symbol, "minute-bars", interval, limit],
    queryFn: async (): Promise<MinuteBarsResponse> => {
      const response = await client.api.v1.instruments[":symbol"]["minute-bars"].$get({
        param: { symbol },
        query: { interval, limit },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 30_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    // 30 s while live: the newest bar is updated in place on the open chart.
    refetchInterval: options?.refetchInterval ?? false,
  });

/**
 * One price level of the five-level order book (`GET .../depth`).
 *
 * `price` is in the instrument's currency and `volume` is in **股** (shares), the
 * same unit the intraday/minute feeds use. A-share terminals print sizes in 手
 * (100 shares); the conversion belongs to the UI (`depth-model.ts`), so the wire
 * contract stays unit-consistent with every other series.
 */
export interface DepthLevel {
  price: number;
  volume: number;
}

/** Order-book snapshot: asks and bids in the vendor's order, plus its clock. */
export interface DepthSnapshot {
  asks: DepthLevel[];
  bids: DepthLevel[];
  /** Exchange clock of the snapshot (`HH:MM:SS`), when the vendor prints one. */
  time?: string;
}

/**
 * Degradable envelope of the depth endpoint, exactly like the intraday block:
 * `unavailable` is a normal answer (vendor down, limit-locked symbol, endpoint
 * not deployed yet), never an HTTP error the page has to recover from.
 */
export type DepthResponse =
  | { status: "ok"; data: DepthSnapshot }
  | { status: "unavailable"; note: string; notDeployed?: boolean };

function parseDepthLevel(value: unknown): DepthLevel | null {
  if (!isRecord(value)) return null;
  const price = value.price;
  const volume = value.volume;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return null;
  if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0) return null;
  return { price, volume };
}

/** `null` when the field is missing/malformed; `[]` is a valid (empty) side. */
function parseDepthLevels(value: unknown): DepthLevel[] | null {
  if (!Array.isArray(value)) return null;
  const levels: DepthLevel[] = [];
  for (const entry of value) {
    const parsed = parseDepthLevel(entry);
    if (parsed) levels.push(parsed);
  }
  return levels;
}

/**
 * Parses the depth payload defensively.
 *
 * The route is deployed independently of the web app (and its vendor fields are
 * still settling), so the UI reads it through plain `fetch` instead of the
 * generated RPC client: an undeployed route must surface as the rendered
 * "盘口暂不可用" state, not as a build error. Anything unparseable degrades to
 * `unavailable` with a diagnostic note.
 */
export function parseDepth(payload: unknown): DepthResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed depth payload." };
  if (payload.status === "unavailable") {
    return {
      status: "unavailable",
      note: typeof payload.note === "string" ? payload.note : "Order book unavailable.",
    };
  }
  if (payload.status !== "ok" || !isRecord(payload.data)) {
    return { status: "unavailable", note: "Malformed depth payload." };
  }
  const asks = parseDepthLevels(payload.data.asks);
  const bids = parseDepthLevels(payload.data.bids);
  if (!asks || !bids) return { status: "unavailable", note: "Order book levels are missing." };
  const time = typeof payload.data.time === "string" ? payload.data.time : undefined;
  return { status: "ok", data: { asks, bids, ...(time === undefined ? {} : { time }) } };
}

/**
 * Five-level order book (`GET /api/v1/instruments/{symbol}/depth`).
 *
 * Called through `fetch` (not the typed RPC client) because the route lands in
 * parallel with this UI: a 404 is classified as "not deployed yet" and rendered
 * as 「盘口暂不可用」 instead of failing the page. The request never throws — a
 * network error is another `unavailable` — and polling is driven by the caller:
 * `refetchInterval` is 4 s only while the A-share session is open.
 */
const depthQuery = (
  symbol: string,
  options?: { enabled?: boolean; refetchInterval?: number | false },
) =>
  queryOptions({
    queryKey: ["instrument", symbol, "depth"],
    queryFn: async (): Promise<DepthResponse> => {
      try {
        const response = await fetch(
          `${API_URL}/api/v1/instruments/${encodeURIComponent(symbol)}/depth`,
          { credentials: "include" },
        );
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseDepth(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: 3_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

/**
 * Batch quote read (`GET /api/v1/quotes?symbols=A,B,C`).
 *
 * One request refreshes the price header plus every index/watchlist row on a
 * screen, which is what keeps a live page from fanning out into N requests.
 * The route is deployed in parallel with this UI and is therefore called
 * through `fetch` rather than the generated RPC client: a 404 is classified as
 * "not deployed yet" and callers fall back to the single-symbol profile quote
 * (symbol page) or the overview query (dashboard), instead of failing the page.
 *
 * The request never throws — a network hiccup is another `unavailable` — and
 * the payload is parsed defensively by `parseQuotes`.
 */
const quotesQuery = (
  symbols: readonly string[],
  options?: LiveQueryOptions & { staleTime?: number },
) =>
  queryOptions({
    // Sorted so two regions asking for the same set share one cache entry.
    queryKey: ["quotes", [...symbols].sort().join(",")],
    queryFn: async (): Promise<QuotesResponse> => {
      const unique = [...new Set(symbols)].slice(0, MAX_BATCH_SYMBOLS);
      if (unique.length === 0) return { status: "ok", data: { quotes: [] } };
      try {
        const response = await fetch(
          `${API_URL}/api/v1/quotes?symbols=${encodeURIComponent(unique.join(","))}`,
          { credentials: "include" },
        );
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseQuotes(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: options?.staleTime ?? 1_500,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

/**
 * Realtime index snapshot (`GET /api/v1/index/quotes?symbols=`).
 *
 * The batch quote route quotes stocks only, so an index request comes back
 * partial; this dedicated route is the contract that finally refreshes the
 * index strip for real. It answers the same degradable envelope as `/quotes`
 * (`{ status: "ok", data: { quotes, asOf } } | { status: "unavailable", note }`),
 * so the payload is parsed by the same defensive `parseQuotes` and the request
 * never throws.
 *
 * The route ships in parallel with this UI and is therefore called through
 * `fetch`, not the generated RPC client: a 404 is classified as "not deployed
 * yet" and the strip falls back to the overview indices instead of failing the
 * page. Callers own the cadence (`INDEX_QUOTE_INTERVAL_MS` in a live session).
 */
const indexQuotesQuery = (
  symbols: readonly string[],
  options?: LiveQueryOptions & { staleTime?: number },
) =>
  queryOptions({
    // Sorted so the two index strips share one cache entry per symbol set.
    queryKey: ["index-quotes", [...symbols].sort().join(",")],
    queryFn: async (): Promise<QuotesResponse> => {
      const unique = [...new Set(symbols)].slice(0, MAX_BATCH_SYMBOLS);
      if (unique.length === 0) return { status: "ok", data: { quotes: [] } };
      try {
        const response = await fetch(
          `${API_URL}/api/v1/index/quotes?symbols=${encodeURIComponent(unique.join(","))}`,
          { credentials: "include" },
        );
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseQuotes(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    // One second: the caller polls at 2 s while live, so a remount inside the
    // same beat reuses the snapshot instead of firing twice.
    staleTime: options?.staleTime ?? 1_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

const watchlistsQuery = queryOptions({
  queryKey: ["watchlists"],
  queryFn: async () => {
    const response = await client.api.v1.watchlists.$get({ query: { market: "cn" } });
    if (!response.ok) throw await apiError(response);
    return response.json();
  },
});

/**
 * The server-side daily review for one `YYYY-MM-DD` day.
 *
 * `review` is nullable on purpose: a day that was never written is a valid
 * answer, distinct from a failed request. Reads are public, so the form can
 * show the stored record before the visitor signs in.
 */
const dailyReviewQuery = (date: string) =>
  queryOptions({
    queryKey: ["daily-review", date],
    queryFn: async (): Promise<{ review: DailyReview | null }> => {
      const response = await client.api.v1.daily.reviews.$get({ query: { date } });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 30_000,
  });

/**
 * Recent daily reviews, newest first: the signed-in user's own rows plus the
 * shared system rows (`authorId: null`) the API merges in. The history list on
 * /daily uses it to jump between days; it is a cap, not a pagination cursor.
 */
const dailyReviewHistoryQuery = (limit = 30) =>
  queryOptions({
    queryKey: ["daily-review", "history", limit],
    queryFn: async (): Promise<{ reviews: DailyReview[] }> => {
      const response = await client.api.v1.daily.reviews.history.$get({ query: { limit } });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 15_000,
  });

/**
 * Upserts the review for `reviewDate`. Throws `ApiClientError` with status 401
 * when auth is enabled and the visitor is signed out — the caller keeps the
 * local draft in that case instead of losing the text.
 */
async function saveDailyReview(input: UpsertDailyReviewInput): Promise<DailyReview> {
  const response = await client.api.v1.daily.reviews.$put({ json: input });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  // `PUT` always writes a record, but the shared response schema is nullable for
  // `GET`; treat an empty body as a failed save instead of silently succeeding.
  if (!body.review)
    throw new ApiClientError("Daily review was saved but not returned", 200, "EMPTY_REVIEW");
  return body.review;
}

/**
 * Reproducibility registry (`GET /api/v1/research/registry`).
 *
 * Registration reads stay public even when auth is enabled, so the ledger page
 * can render the evidence chain before sign-in. Rows are content addresses
 * (`configHash + dataAsOf + seed`); `offset` is page-numbered because the API
 * caps `limit` at 200.
 */
const registryQuery = (
  params: { limit?: number; offset?: number; experimentId?: string; hypothesisId?: string } = {},
) =>
  queryOptions({
    queryKey: [
      "research",
      "registry",
      params.experimentId ?? "",
      params.hypothesisId ?? "",
      params.limit ?? 50,
      params.offset ?? 0,
    ],
    queryFn: async () => {
      const response = await client.api.v1.research.registry.$get({
        query: {
          ...(params.experimentId ? { experimentId: params.experimentId } : {}),
          ...(params.hypothesisId ? { hypothesisId: params.hypothesisId } : {}),
          limit: params.limit ?? 50,
          offset: params.offset ?? 0,
        },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 30_000,
    retry: 1,
  });

/**
 * Audit log read surface (`GET /api/v1/audit`).
 *
 * This is a privileged read: with an auth provider configured a signed-out
 * visitor gets 401, which is a *state* rather than a transient failure, so the
 * query never retries it and the panel renders a sign-in card instead.
 */
const auditLogQuery = (
  params: {
    limit?: number;
    offset?: number;
    entity?: string;
    entityId?: string;
    action?: string;
    actorId?: string;
  } = {},
) =>
  queryOptions({
    queryKey: [
      "audit",
      params.entity ?? "",
      params.entityId ?? "",
      params.action ?? "",
      params.actorId ?? "",
      params.limit ?? 30,
      params.offset ?? 0,
    ],
    queryFn: async () => {
      const response = await client.api.v1.audit.$get({
        query: {
          ...(params.entity ? { entity: params.entity } : {}),
          ...(params.entityId ? { entityId: params.entityId } : {}),
          ...(params.action ? { action: params.action } : {}),
          ...(params.actorId ? { actorId: params.actorId } : {}),
          limit: params.limit ?? 30,
          offset: params.offset ?? 0,
        },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 15_000,
    retry: false,
  });

/**
 * Current lifecycle position of one strategy (`GET /api/v1/research/strategies/{id}`).
 *
 * The lookup is explicit (an id argument), so the query stays disabled until
 * the user submits one; a 404 is rendered as "no lifecycle yet", not an error.
 */
const strategyStateQuery = (strategyId: string | null) =>
  queryOptions({
    queryKey: ["research", "strategy", strategyId],
    queryFn: async () => {
      const response = await client.api.v1.research.strategies[":id"].$get({
        param: { id: strategyId ?? "" },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    enabled: strategyId !== null && strategyId.length > 0,
    staleTime: 15_000,
    retry: false,
  });

/** Buried strategies, newest first (`GET /api/v1/research/strategies/graveyard`). */
const strategyGraveyardQuery = (params: { limit?: number; offset?: number } = {}) =>
  queryOptions({
    queryKey: ["research", "strategy", "graveyard", params.limit ?? 30, params.offset ?? 0],
    queryFn: async () => {
      const response = await client.api.v1.research.strategies.graveyard.$get({
        query: { limit: params.limit ?? 30, offset: params.offset ?? 0 },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    staleTime: 60_000,
    retry: 1,
  });

/**
 * One paper account's evidence window
 * (`GET /api/v1/paper/accounts/{id}`): the account, the most recent 60 daily
 * NAV observations (oldest first), the fills inside that window and both
 * GATE 02/03 verdicts recomputed by the API from exactly those rows.
 *
 * Reads are public, so a signed-out visitor can inspect an account when the id
 * is known. The query is disabled until an id is selected; 404 is a rendered
 * state, not a retryable transport failure.
 */
async function fetchPaperAccountDetail(accountId: string) {
  const response = await client.api.v1.paper.accounts[":id"].$get({ param: { id: accountId } });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

const paperAccountDetailQuery = (accountId: string | null) =>
  queryOptions({
    queryKey: ["paper", "account", accountId],
    queryFn: () => fetchPaperAccountDetail(accountId ?? ""),
    enabled: accountId !== null && accountId.length > 0,
    staleTime: 15_000,
    retry: false,
  });

/** Body of `POST /api/v1/paper/accounts`; the capital anchors `pnlPct`. */
export interface PaperAccountInput {
  strategyId: string;
  name: string;
  initialCapital: number;
}

/** Body of `POST /api/v1/paper/accounts/{id}/nav`. */
export interface PaperNavInput {
  /** Trading day (`YYYY-MM-DD`); `(accountId, date)` is the upsert key. */
  date: string;
  nav: number;
  cash?: number;
  positionsValue?: number;
}

/** Body of `POST /api/v1/paper/accounts/{id}/fills`. */
export interface PaperFillInput {
  date: string;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  /** Defaults to `qty × price`; send it only when the effective notional differs. */
  notional?: number;
  /** Commission + slippage; defaults to 0. */
  fee?: number;
}

/** Creates the book GATE 02 is evaluated on. Requires a session when auth is on. */
async function createPaperAccount(input: PaperAccountInput) {
  const response = await client.api.v1.paper.accounts.$post({ json: input });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.account;
}

/** Writes (or corrects) one daily NAV observation; same-day posts replace. */
async function savePaperNav(accountId: string, input: PaperNavInput) {
  const response = await client.api.v1.paper.accounts[":id"].nav.$post({
    param: { id: accountId },
    json: input,
  });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.nav;
}

/** Appends one executed fill (append-only evidence). */
async function savePaperFill(accountId: string, input: PaperFillInput) {
  const response = await client.api.v1.paper.accounts[":id"].fills.$post({
    param: { id: accountId },
    json: input,
  });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.fill;
}

/* -------------------------------------------------------------------------- */
/* Paper → portfolio snapshot                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Book name of the portfolio snapshot derived from one paper account.
 *
 * The paper book and the portfolio API share one snapshot store, so a derivation
 * is stored under `paper:<accountId>`; the page reads it back by the same name
 * after a reload, which is why the rule lives here instead of at a call site.
 */
function paperPortfolioName(accountId: string): string {
  return `paper:${accountId}`;
}

/**
 * One position of a portfolio snapshot. `weight` is a fraction of NAV (`0.05` =
 * 5%) and is optional: the derive contract admits a writer that only knows
 * shares, and the UI then says "no weight" instead of inventing 0%.
 */
export interface PaperPortfolioPosition {
  symbol: string;
  weight?: number;
  shares?: number;
  marketValue?: number;
}

/** One stored portfolio snapshot (`asOf` is a trading day, `YYYY-MM-DD`). */
export interface PaperPortfolioSnapshot {
  id: string;
  asOf: string;
  name: string;
  nav: number;
  cash: number;
  positions: PaperPortfolioPosition[];
  note?: string | null;
}

/** Body of `POST /api/v1/paper/accounts/{id}/derive-portfolio`. */
export interface DerivePaperPortfolioInput {
  asOf?: string;
  name?: string;
}

/** One derivation: the stored snapshot plus the API's non-fatal warnings. */
export interface DerivePaperPortfolioResult {
  snapshot: PaperPortfolioSnapshot;
  warnings: string[];
}

/**
 * Derives (and stores) the account's portfolio snapshot from its fills and
 * latest NAV.
 *
 * The route is deployed independently of the web app, so it is called through
 * `fetch` instead of the generated RPC client: an endpoint that is not deployed
 * yet must surface as a classified `404` (the button then explains "not
 * available yet") rather than be absent from the RPC types and break the build.
 * The response is parsed defensively for the same deploy-skew reason.
 */
async function derivePaperPortfolio(
  accountId: string,
  input: DerivePaperPortfolioInput = {},
): Promise<DerivePaperPortfolioResult> {
  const response = await fetch(
    `${API_URL}/api/v1/paper/accounts/${encodeURIComponent(accountId)}/derive-portfolio`,
    {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!response.ok) throw await apiError(response);

  const body = (await response.json().catch(() => null)) as {
    snapshot?: PaperPortfolioSnapshot;
    warnings?: unknown;
  } | null;
  if (!body?.snapshot) {
    throw new ApiClientError(
      "The derive endpoint returned no snapshot",
      response.status,
      "EMPTY_DERIVE",
    );
  }
  return {
    snapshot: body.snapshot,
    warnings: Array.isArray(body.warnings)
      ? body.warnings.filter((warning): warning is string => typeof warning === "string")
      : [],
  };
}

/**
 * Latest stored portfolio snapshot of one paper account
 * (`GET /api/v1/portfolio/snapshots/latest?name=paper:<id>`).
 *
 * `404` means "nothing derived for this book yet": a rendered empty state, not
 * a retryable failure, so the read never retries.
 */
const paperPortfolioSnapshotQuery = (accountId: string | null) =>
  queryOptions({
    queryKey: ["portfolio", "snapshot", "paper", accountId],
    queryFn: async (): Promise<{ snapshot: PaperPortfolioSnapshot }> => {
      const response = await client.api.v1.portfolio.snapshots.latest.$get({
        query: { name: paperPortfolioName(accountId ?? "") },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    enabled: accountId !== null && accountId.length > 0,
    staleTime: 15_000,
    retry: false,
  });

/* -------------------------------------------------------------------------- */
/* Risk runtime (KILL SWITCH + pure pre-trade check)                           */
/* -------------------------------------------------------------------------- */

/**
 * Current kill-switch state plus the hard limits in force
 * (`GET /api/v1/risk`).
 *
 * The read is privileged: with an auth provider configured a signed-out visitor
 * gets 401, which is a rendered sign-in state rather than a transient failure,
 * so the query never retries. An auth-less local/demo boot (`auth: null`)
 * answers 200 for everyone, which is exactly the "本地放行" case.
 */
async function fetchRiskStatus() {
  const response = await client.api.v1.risk.$get();
  if (!response.ok) throw await apiError(response);
  return response.json();
}

const riskStatusQuery = () =>
  queryOptions({
    queryKey: ["risk", "status"],
    queryFn: fetchRiskStatus,
    staleTime: 15_000,
    retry: false,
  });

/** Body of `POST /api/v1/risk/check`; every ratio is a decimal fraction. */
export interface RiskCheckInput {
  /** Long positions; an empty sector is aggregated under `unknown` by the API. */
  positions: Array<{ symbol: string; sector: string; marketValue: number }>;
  /** Net asset value in CNY; non-positive values are reported, not rejected. */
  nav: number;
  /** Authoritative sector weights; defaults to aggregation from `positions`. */
  sectorExposure?: Record<string, number>;
  /** Net exposure as a fraction of NAV (negative = net short). */
  netExposurePct?: number;
  /** Signed daily P&L as a fraction of NAV. */
  dailyPnlPct?: number;
  /** Drawdown from the high-water mark as a positive fraction. */
  drawdownPct?: number;
}

/**
 * Pure pre-trade check (`POST /api/v1/risk/check`).
 *
 * It writes nothing and reuses the engine's own limit/circuit-breaker rules, so
 * it is safe to call on every preview. A 400 means invalid inputs (the API
 * refuses non-finite values rather than silently skipping the check).
 */
async function runRiskCheck(input: RiskCheckInput) {
  const response = await client.api.v1.risk.check.$post({ json: input });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

/** Freezes the platform (`POST /api/v1/risk/kill`, approver+). Reason required. */
async function freezeRisk(reason: string) {
  const response = await client.api.v1.risk.kill.$post({ json: { reason } });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

/** Re-arms the platform (`POST /api/v1/risk/reset`, approver+). Reason required. */
async function resetRisk(reason: string) {
  const response = await client.api.v1.risk.reset.$post({ json: { reason } });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

/* -------------------------------------------------------------------------- */
/* L5 analytics (attribution + Alpha decay)                                    */
/* -------------------------------------------------------------------------- */

/** Query of `GET /api/v1/analytics/attribution`; `days` is the NAV window. */
export interface AttributionParams {
  accountId: string;
  /** Index symbol; the API defaults to `000300.SH` when omitted. */
  benchmark?: string;
  /** 20..250 recent NAV observations; the API defaults to 60. */
  days?: number;
}

/**
 * Approximate Brinson attribution for one paper account
 * (`GET /api/v1/analytics/attribution`).
 *
 * The response is always `{ status, data?, note?, warnings[] }`: `unavailable`
 * is a normal answer ("the evidence is not there"), not a transport failure, so
 * the page renders the API's `note` instead of inventing a 0% decomposition.
 */
async function fetchAttribution(params: AttributionParams) {
  const response = await client.api.v1.analytics.attribution.$get({
    query: {
      accountId: params.accountId,
      ...(params.benchmark ? { benchmark: params.benchmark } : {}),
      ...(params.days === undefined ? {} : { days: params.days }),
    },
  });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

const attributionQuery = (params: AttributionParams) =>
  queryOptions({
    queryKey: [
      "analytics",
      "attribution",
      params.accountId,
      params.benchmark ?? "",
      params.days ?? 0,
    ],
    queryFn: () => fetchAttribution(params),
    staleTime: 30_000,
    // 401 is the rendered sign-in state; 404 an explicit "account gone" card.
    retry: false,
  });

/** Query of `GET /api/v1/analytics/alpha-decay`; `window` is the compare window. */
export interface AlphaDecayParams {
  accountId: string;
  /** 20..250 rolling observations; the API defaults to 60. */
  window?: number;
}

/**
 * Rolling-Sharpe Alpha-decay monitor for one paper account
 * (`GET /api/v1/analytics/alpha-decay`).
 *
 * Same `{ status, data?, note?, warnings[] }` envelope as attribution, so a
 * short NAV series renders "暂不可用" with the API's explanation rather than a
 * fake zero Sharpe.
 */
async function fetchAlphaDecay(params: AlphaDecayParams) {
  const response = await client.api.v1.analytics["alpha-decay"].$get({
    query: {
      accountId: params.accountId,
      ...(params.window === undefined ? {} : { window: params.window }),
    },
  });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

const alphaDecayQuery = (params: AlphaDecayParams) =>
  queryOptions({
    queryKey: ["analytics", "alpha-decay", params.accountId, params.window ?? 0],
    queryFn: () => fetchAlphaDecay(params),
    staleTime: 30_000,
    retry: false,
  });

/* -------------------------------------------------------------------------- */
/* Paper gate application                                                      */
/* -------------------------------------------------------------------------- */

/** Body of `POST /api/v1/paper/accounts/{id}/apply-gate` (both fields optional). */
export interface ApplyPaperGateInput {
  /** One promotion gate per call: `paper` (GATE 02) or `small_capital` (GATE 03). */
  gate?: "paper" | "small_capital";
  /** Promotes the tracked strategy only when the verdict is `passed`. */
  applyTransition?: boolean;
}

/**
 * Evaluates GATE 02/03 from the stored evidence, persists the verdict and
 * (optionally) promotes the strategy (`POST .../apply-gate`).
 *
 * Failures are classified by the caller: 401 sign in, 403 role too low, 422 an
 * illegal promotion (the verdict is still stored), 423 the KILL SWITCH is
 * frozen. `transition` is present only when a promotion actually happened.
 */
async function applyPaperGate(accountId: string, input: ApplyPaperGateInput) {
  const response = await client.api.v1.paper.accounts[":id"]["apply-gate"].$post({
    param: { id: accountId },
    json: input,
  });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

/* -------------------------------------------------------------------------- */
/* Agent usage report                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Wire → view model for `GET /api/v1/agent/usage`.
 *
 * The endpoint is being extended in parallel (`byRole`, `events`) while this
 * page ships, so the report is parsed defensively instead of through the
 * generated RPC client: an old API simply omits two fields and the page says
 * 「暂不可用」, while a malformed row is dropped instead of crashing the report.
 * `limit` stays a plain query parameter for the same deploy-skew reason.
 */

/** One session row: token spend rebuilt from the stored transcript. */
export interface AgentUsageSessionRow {
  id: string;
  title: string;
  model: string;
  used: number;
  /** `true` when at least one turn was estimated from characters. */
  estimated: boolean;
  updatedAt: string;
}

/** One role's aggregated spend (`total = real + estimated`). */
export interface AgentUsageRoleAgg {
  role: string;
  calls: number;
  tokens: number;
  real: number;
  estimated: number;
}

/** One model call, newest first in the wire response. */
export interface AgentUsageEvent {
  role: string;
  model: string;
  tokens: number;
  estimated: boolean;
  createdAt: string;
}

/**
 * Totals as far as the API explains them.
 *
 * `real`/`estimatedTokens` stay `null` when the deployed API only reports a
 * single `used` number; the page then falls back to role aggregation or to the
 * per-session `estimated` flags.
 */
export interface AgentUsageTotals {
  total: number;
  estimated: boolean;
  real: number | null;
  estimatedTokens: number | null;
}

/** Normalised usage report rendered by `/usage`. */
export interface AgentUsageReport {
  sessions: AgentUsageSessionRow[];
  totals: AgentUsageTotals;
  /** `null` means "the deployed API does not return byRole yet". */
  byRole: AgentUsageRoleAgg[] | null;
  /** `null` means "the deployed API does not return events yet". */
  events: AgentUsageEvent[] | null;
}

/** Session budget (`GET /api/v1/agent/sessions/{id}`), as shown on /usage. */
export interface AgentBudgetView {
  /** `0` means unlimited, the API's default for the demo provider. */
  limit: number;
  used: number;
  remaining: number | null;
  estimated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Non-negative finite number, or `null` for anything else (`undefined`, NaN, strings). */
function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseUsageSession(value: unknown): AgentUsageSessionRow | null {
  if (!isRecord(value)) return null;
  const id = stringOrNull(value.id);
  const title = stringOrNull(value.title);
  const model = stringOrNull(value.model);
  const used = countOrNull(value.used);
  const updatedAt = stringOrNull(value.updatedAt);
  if (!id || !title || !model || used === null || !updatedAt) return null;
  return { id, title, model, used, estimated: value.estimated === true, updatedAt };
}

function parseUsageTotals(
  value: unknown,
  sessions: readonly AgentUsageSessionRow[],
): AgentUsageTotals {
  const totals = isRecord(value) ? value : {};
  const used = countOrNull(totals.used) ?? sessions.reduce((sum, row) => sum + row.used, 0);
  return {
    total: used,
    estimated: totals.estimated === true,
    // Present only once the API splits measured from estimated spend.
    real: countOrNull(totals.real),
    estimatedTokens: countOrNull(totals.estimatedTokens),
  };
}

function parseUsageRole(role: string, value: unknown): AgentUsageRoleAgg | null {
  if (!isRecord(value)) return null;
  const real = countOrNull(value.real);
  const estimated = countOrNull(value.estimated);
  const calls = countOrNull(value.calls);
  const tokens = countOrNull(value.tokens) ?? (real ?? 0) + (estimated ?? 0);
  if (calls === null && real === null && estimated === null && tokens === 0) return null;
  return {
    role,
    calls: calls ?? 0,
    tokens,
    real: real ?? 0,
    estimated: estimated ?? 0,
  };
}

function parseUsageByRole(value: unknown): AgentUsageRoleAgg[] | null {
  if (!isRecord(value)) return null;
  const rows: AgentUsageRoleAgg[] = [];
  for (const [role, entry] of Object.entries(value)) {
    const parsed = parseUsageRole(role, entry);
    if (parsed) rows.push(parsed);
  }
  return rows;
}

function parseUsageEvent(value: unknown): AgentUsageEvent | null {
  if (!isRecord(value)) return null;
  const role = stringOrNull(value.role);
  const tokens = countOrNull(value.tokens);
  if (!role || tokens === null) return null;
  return {
    role,
    model: stringOrNull(value.model) ?? "",
    tokens,
    estimated: value.estimated === true,
    createdAt: stringOrNull(value.createdAt) ?? "",
  };
}

function parseUsageEvents(value: unknown): AgentUsageEvent[] | null {
  if (!Array.isArray(value)) return null;
  const rows: AgentUsageEvent[] = [];
  for (const entry of value) {
    const parsed = parseUsageEvent(entry);
    if (parsed) rows.push(parsed);
  }
  return rows;
}

/**
 * Parses the usage payload without ever throwing: anything unparseable becomes
 * an empty/omitted section, so a stale or partial API response still renders a
 * usable report instead of an error screen.
 */
export function parseAgentUsage(payload: unknown): AgentUsageReport {
  const root = isRecord(payload) ? payload : {};
  const sessions: AgentUsageSessionRow[] = [];
  if (Array.isArray(root.sessions)) {
    for (const entry of root.sessions) {
      const parsed = parseUsageSession(entry);
      if (parsed) sessions.push(parsed);
    }
  }
  return {
    sessions,
    totals: parseUsageTotals(root.totals, sessions),
    byRole: parseUsageByRole(root.byRole),
    events: parseUsageEvents(root.events),
  };
}

/** Reads a session's budget out of the session-detail payload. */
export function parseAgentBudget(value: unknown): AgentBudgetView | null {
  if (!isRecord(value)) return null;
  const limit = countOrNull(value.limit);
  const used = countOrNull(value.used);
  if (limit === null || used === null) return null;
  const remaining = value.remaining === null ? null : countOrNull(value.remaining);
  return { limit, used, remaining, estimated: value.estimated === true };
}

/**
 * Token usage for the signed-in user (`GET /api/v1/agent/usage`).
 *
 * One retry is deliberately omitted: 401 is a rendered sign-in state, and a
 * missing/extra field is handled by `parseAgentUsage`, so a failed read is a
 * real failure worth surfacing with a retry button.
 */
const usageQuery = (limit = 20) =>
  queryOptions({
    queryKey: ["agent", "usage", limit],
    queryFn: async (): Promise<AgentUsageReport> => {
      const response = await fetch(`${API_URL}/api/v1/agent/usage?limit=${limit}`, {
        credentials: "include",
      });
      if (!response.ok) throw await apiError(response);
      return parseAgentUsage(await response.json().catch(() => null));
    },
    staleTime: 30_000,
    retry: false,
  });

/**
 * Budget of one session, read through `fetch` for the same deploy-skew reason
 * as the report: the page only needs `budget`, and a session detail that cannot
 * be read is a missing hint (null), never an error on the usage page.
 */
const agentSessionBudgetQuery = (sessionId: string | null) =>
  queryOptions({
    queryKey: ["agent", "session-budget", sessionId],
    queryFn: async (): Promise<AgentBudgetView | null> => {
      const response = await fetch(
        `${API_URL}/api/v1/agent/sessions/${encodeURIComponent(sessionId ?? "")}`,
        { credentials: "include" },
      );
      if (!response.ok) return null;
      const body = (await response.json().catch(() => null)) as unknown;
      return parseAgentBudget(isRecord(body) ? body.budget : null);
    },
    enabled: sessionId !== null && sessionId.length > 0,
    staleTime: 60_000,
    retry: false,
  });

/* -------------------------------------------------------------------------- */
/* Market desk: treemap, sparkline and datasource probes                       */
/* -------------------------------------------------------------------------- */

/**
 * One tile of the market treemap (`GET /api/v1/market/treemap`).
 *
 * The route ships in parallel with the desk UI, so every field but the identity
 * is optional on the wire: `price` is `null` when the vendor omitted it and
 * `weight` (turnover / market value) falls back to equal weighting because a
 * treemap with an invented area is worse than one with equal squares.
 */
export interface MarketTreemapNode {
  symbol: string;
  name: string;
  price: number | null;
  /** Ratio on the wire (`0.031` = +3.1%). */
  changePercent: number;
  /** Optional area weight in CNY; `null` → the layout uses equal weights. */
  weight: number | null;
}

/** One sector group of the treemap. */
export interface MarketTreemapGroup {
  sector: string;
  nodes: MarketTreemapNode[];
}

/** Parsed treemap payload. */
export interface MarketTreemapData {
  asOf: string;
  groups: MarketTreemapGroup[];
  source: string;
}

/**
 * Degradable treemap envelope: `unavailable` is a normal answer while the route
 * rolls out (or the upstream pool is blocked), and the desk then builds a
 * simplified heatmap from the pools/boards/top-movers it already has.
 */
export type MarketTreemapResponse =
  | { status: "ok"; data: MarketTreemapData }
  | { status: "unavailable"; note: string; notDeployed?: boolean };

function positiveOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseTreemapNode(value: unknown): MarketTreemapNode | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol : null;
  const name = typeof value.name === "string" ? value.name : null;
  const changePercent =
    typeof value.changePercent === "number" && Number.isFinite(value.changePercent)
      ? value.changePercent
      : null;
  if (!symbol || !name || changePercent === null) return null;
  return {
    symbol,
    name,
    price: positiveOrNull(value.price),
    changePercent,
    weight:
      positiveOrNull(value.amount) ??
      positiveOrNull(value.turnover) ??
      positiveOrNull(value.marketValue) ??
      positiveOrNull(value.weight),
  };
}

/**
 * Parses the treemap payload defensively.
 *
 * A malformed node is dropped, never allowed to fail the whole heatmap; a body
 * that carries no usable group degrades to `unavailable` so the desk can build
 * its fallback instead of painting an empty canvas.
 */
export function parseMarketTreemap(payload: unknown): MarketTreemapResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed treemap payload." };
  if (payload.status === "unavailable") {
    return {
      status: "unavailable",
      note: typeof payload.note === "string" ? payload.note : "Treemap unavailable.",
    };
  }
  if (payload.status !== "ok" || !isRecord(payload.data)) {
    return { status: "unavailable", note: "Malformed treemap payload." };
  }
  const data = payload.data;
  const groups: MarketTreemapGroup[] = [];
  if (Array.isArray(data.groups)) {
    for (const entry of data.groups) {
      if (!isRecord(entry)) continue;
      const sector =
        typeof entry.sector === "string" && entry.sector.length > 0 ? entry.sector : null;
      if (!sector || !Array.isArray(entry.nodes)) continue;
      const nodes: MarketTreemapNode[] = [];
      for (const node of entry.nodes) {
        const parsed = parseTreemapNode(node);
        if (parsed) nodes.push(parsed);
      }
      if (nodes.length > 0) groups.push({ sector, nodes });
    }
  }
  if (groups.length === 0) return { status: "unavailable", note: "Treemap payload has no nodes." };
  return {
    status: "ok",
    data: {
      asOf: typeof data.asOf === "string" ? data.asOf : "",
      groups,
      source: typeof data.source === "string" ? data.source : "treemap",
    },
  };
}

/** `GET /api/v1/market/treemap?universe=pools&limit=60`. */
const marketTreemapQuery = (
  universe = "pools",
  limit = 60,
  options?: LiveQueryOptions & { staleTime?: number },
) =>
  queryOptions({
    queryKey: ["market", "treemap", universe, limit],
    queryFn: async (): Promise<MarketTreemapResponse> => {
      try {
        const params = new URLSearchParams({ universe, limit: String(limit) });
        const response = await fetch(`${API_URL}/api/v1/market/treemap?${params.toString()}`, {
          credentials: "include",
        });
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseMarketTreemap(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: options?.staleTime ?? 15_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

/** One intraday sparkline series (`GET /api/v1/market/sparkline`). */
export interface MarketSparklineSeries {
  symbol: string;
  points: number[];
}

/** Parsed sparkline payload. */
export interface MarketSparklineData {
  asOf?: string;
  series: MarketSparklineSeries[];
}

/** Degradable sparkline envelope, same contract as the treemap block. */
export type MarketSparklineResponse =
  | { status: "ok"; data: MarketSparklineData }
  | { status: "unavailable"; note: string; notDeployed?: boolean };

function parseSparklinePoints(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const points: number[] = [];
  for (const entry of value) {
    if (typeof entry === "number" && Number.isFinite(entry)) points.push(entry);
  }
  return points.length >= 2 ? points : null;
}

function parseSparklineSeries(value: unknown): MarketSparklineSeries | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol : null;
  // The route contract prints `closes`; `points`/`values` are kept for the
  // earlier shape so a deploy skew never blanks the index trend panel.
  const points = parseSparklinePoints(value.closes ?? value.points ?? value.values);
  if (!symbol || !points) return null;
  return { symbol, points };
}

/**
 * Parses the sparkline payload in either shape the route may ship: an array of
 * `{ symbol, points }` rows, or a plain `{ symbol: number[] }` record. Both are
 * mapped to the same series list so the desk never depends on the final shape.
 */
export function parseMarketSparkline(payload: unknown): MarketSparklineResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed sparkline payload." };
  if (payload.status === "unavailable") {
    return {
      status: "unavailable",
      note: typeof payload.note === "string" ? payload.note : "Sparkline unavailable.",
    };
  }
  if (payload.status !== "ok" || !isRecord(payload.data)) {
    return { status: "unavailable", note: "Malformed sparkline payload." };
  }
  const data = payload.data;
  const series: MarketSparklineSeries[] = [];
  if (Array.isArray(data.series)) {
    for (const entry of data.series) {
      const parsed = parseSparklineSeries(entry);
      if (parsed) series.push(parsed);
    }
  } else if (Array.isArray(data)) {
    for (const entry of data) {
      const parsed = parseSparklineSeries(entry);
      if (parsed) series.push(parsed);
    }
  } else {
    for (const [symbol, points] of Object.entries(data)) {
      const parsed = parseSparklinePoints(points);
      if (parsed) series.push({ symbol, points: parsed });
    }
  }
  if (series.length === 0)
    return { status: "unavailable", note: "Sparkline payload has no series." };
  return {
    status: "ok",
    data: {
      series,
      ...(typeof data.asOf === "string" ? { asOf: data.asOf } : {}),
    },
  };
}

/** `GET /api/v1/market/sparkline?symbols=&points=40`. */
const marketSparklineQuery = (
  symbols: readonly string[],
  points = 40,
  options?: LiveQueryOptions & { staleTime?: number },
) =>
  queryOptions({
    queryKey: ["market", "sparkline", [...symbols].sort().join(","), points],
    queryFn: async (): Promise<MarketSparklineResponse> => {
      const unique = [...new Set(symbols)].slice(0, MAX_BATCH_SYMBOLS);
      if (unique.length === 0) return { status: "ok", data: { series: [] } };
      try {
        const params = new URLSearchParams({ symbols: unique.join(","), points: String(points) });
        const response = await fetch(`${API_URL}/api/v1/market/sparkline?${params.toString()}`, {
          credentials: "include",
        });
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseMarketSparkline(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: options?.staleTime ?? 30_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });

/** Totals of one datasource probe report; `ok`/`failed` are sample counts. */
export interface DatasourceProbeTotals {
  endpoints: number;
  samples: number;
  ok: number;
  degraded: number;
  failed: number;
}

/** One interface row of the probe report. */
export interface DatasourceProbeInterface {
  id: string;
  title: string | null;
  samples: number;
  ok: number;
  degraded: number;
  failed: number;
  lastStatus: "ok" | "degraded" | "failed";
}

/** Parsed datasource probe report. */
export interface DatasourceProbesData {
  generatedAt: string | null;
  note: string | null;
  totals: DatasourceProbeTotals;
  interfaces: DatasourceProbeInterface[];
}

/** Degradable probe envelope; the health badge renders `unavailable` as grey. */
export type DatasourceProbesResponse =
  | { status: "ok"; data: DatasourceProbesData }
  | { status: "unavailable"; note: string };

function probeCount(value: unknown): number {
  return nonNegativeOrNull(value) ?? 0;
}

function parseProbeTotals(value: unknown): DatasourceProbeTotals {
  const record = isRecord(value) ? value : {};
  return {
    endpoints: probeCount(record.endpoints),
    samples: probeCount(record.samples),
    ok: probeCount(record.ok),
    degraded: probeCount(record.degraded),
    failed: probeCount(record.failed),
  };
}

function parseProbeInterface(value: unknown): DatasourceProbeInterface | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : null;
  if (!id) return null;
  const status =
    value.lastStatus === "ok" || value.lastStatus === "degraded" || value.lastStatus === "failed"
      ? value.lastStatus
      : "ok";
  return {
    id,
    title: typeof value.title === "string" ? value.title : null,
    samples: probeCount(value.samples),
    ok: probeCount(value.ok),
    degraded: probeCount(value.degraded),
    failed: probeCount(value.failed),
    lastStatus: status,
  };
}

/**
 * Parses the committed probe report.
 *
 * `summary.totals` is the documented location; the live route currently sends
 * the same block at the top level, so both are accepted. Rows come from
 * `interfaces` (route) or `summary.rows` (report file), which keeps the health
 * badge working across the two shapes.
 */
export function parseDatasourceProbes(payload: unknown): DatasourceProbesResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed probes payload." };
  const summary = isRecord(payload.summary) ? payload.summary : {};
  const totalsSource = summary.totals ?? payload.totals;
  if (!isRecord(totalsSource)) {
    return { status: "unavailable", note: "Probe report has no totals." };
  }
  const rowsSource = payload.interfaces ?? summary.rows;
  const interfaces: DatasourceProbeInterface[] = [];
  if (Array.isArray(rowsSource)) {
    for (const entry of rowsSource) {
      const parsed = parseProbeInterface(entry);
      if (parsed) interfaces.push(parsed);
    }
  }
  return {
    status: "ok",
    data: {
      generatedAt: typeof payload.generatedAt === "string" ? payload.generatedAt : null,
      note: typeof payload.note === "string" ? payload.note : null,
      totals: parseProbeTotals(totalsSource),
      interfaces,
    },
  };
}

/**
 * Datasource health report (`GET /api/v1/datasource/probes`).
 *
 * The report is a committed sweep, not a live poll, so the badge reads it at a
 * 60 s cadence and never with a shorter TTL: more traffic cannot make a probe
 * report newer.
 */
const datasourceProbesQuery = (options?: LiveQueryOptions) =>
  queryOptions({
    queryKey: ["datasource", "probes"],
    queryFn: async (): Promise<DatasourceProbesResponse> => {
      try {
        const response = await fetch(`${API_URL}/api/v1/datasource/probes`, {
          credentials: "include",
        });
        if (!response.ok) return { status: "unavailable", note: `HTTP ${response.status}` };
        return parseDatasourceProbes(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: 60_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? 60_000,
  });

/* -------------------------------------------------------------------------- */
/* Market map: whole-market industry tree (Shenwan)                            */
/* -------------------------------------------------------------------------- */

/**
 * One stock of the whole-market map (`GET /api/v1/market/map`).
 *
 * `marketCap` is the whole-market snapshot's total capitalisation in CNY and is
 * the default area weight; `floatMarketCap` is the fallback when a symbol has no
 * total cap, and `amount` the last resort. All three are nullable because the
 * route degrades: the older stored payload carries only prices, and painting a
 * market-cap heatmap without caps must fall back to equal squares rather than
 * inventing an area.
 */
export interface MarketMapNode {
  symbol: string;
  name: string;
  price: number | null;
  /** Ratio on the wire (`0.031` = +3.1%). */
  changePercent: number;
  /** Turnover in CNY; the area weight when the route is asked for `weight=amount`. */
  amount: number | null;
  /** Total market capitalisation in CNY (whole-market snapshot). */
  marketCap: number | null;
  /** Free-float market capitalisation in CNY. */
  floatMarketCap: number | null;
}

/** One Shenwan industry group of the whole-market map. */
export interface MarketMapGroup {
  industry: string;
  /** Weighted mean change of the group, a ratio like the node values. */
  changePercent: number;
  nodes: MarketMapNode[];
}

/** The group's leading stock, as the map route reports it. */
export interface MarketMapLeader {
  symbol: string;
  name: string;
  changePercent: number;
}

/** One industry of the ranking table. `nodeCount` is the group size. */
export interface MarketMapIndustry {
  industry: string;
  changePercent: number;
  nodeCount: number;
  leader: MarketMapLeader | null;
}

/** One pre-binned market-width bucket, as the route reports it. */
export interface MarketMapBin {
  bucket: string;
  count: number;
}

/** Market width of the whole universe plus its 9 histogram bins. */
export interface MarketMapBreadthData {
  bins: MarketMapBin[];
  up: number;
  down: number;
  flat: number;
}

/**
 * The column the map route weighted by.
 *
 * The backend mirrors the frontend fallback chain: total cap first, then float
 * cap, then turnover, then equal weight. `null` on a parsed payload means the
 * route did not say (the older stored map), so the view model derives the
 * effective basis from node coverage instead of trusting it.
 */
export type MarketMapWeightBasis = "marketCap" | "amount" | "volume" | "equal";

const MARKET_MAP_WEIGHT_BASES: readonly MarketMapWeightBasis[] = [
  "marketCap",
  "amount",
  "volume",
  "equal",
];

function parseWeightBasis(value: unknown): MarketMapWeightBasis | null {
  return typeof value === "string" && (MARKET_MAP_WEIGHT_BASES as readonly string[]).includes(value)
    ? (value as MarketMapWeightBasis)
    : null;
}

/** Parsed whole-market map payload. */
export interface MarketMapData {
  asOf: string;
  source: string;
  groups: MarketMapGroup[];
  breadth: MarketMapBreadthData;
  industries: MarketMapIndustry[];
  /** The whole-market symbol count behind `breadth` (≥ the painted nodes). */
  total: number;
  /** Nodes that carry an industry classification; `null` when not reported. */
  covered: number | null;
  /** Declared weight basis; `null` on payloads that predate market caps. */
  weightBasis: MarketMapWeightBasis | null;
}

/**
 * Degradable whole-market map envelope.
 *
 * The route ships in parallel with this desk and needs a full industry sync
 * before it can answer, so `unavailable` is the normal state until then: the
 * desk keeps the older pools/boards heatmap and labels it with the cached date.
 */
export type MarketMapResponse =
  | { status: "ok"; data: MarketMapData }
  | { status: "unavailable"; note: string; notDeployed?: boolean };

function parseMapNode(value: unknown): MarketMapNode | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol : null;
  const name = typeof value.name === "string" ? value.name : null;
  const changePercent =
    typeof value.changePercent === "number" && Number.isFinite(value.changePercent)
      ? value.changePercent
      : null;
  if (!symbol || !name || changePercent === null) return null;
  return {
    symbol,
    name,
    price: positiveOrNull(value.price),
    changePercent,
    amount: positiveOrNull(value.amount) ?? positiveOrNull(value.turnover),
    marketCap: positiveOrNull(value.marketCap),
    // The route may print either the canonical name or a `floatCap` shorthand;
    // both describe the same column.
    floatMarketCap: positiveOrNull(value.floatMarketCap) ?? positiveOrNull(value.floatCap),
  };
}

function parseMapLeader(value: unknown): MarketMapLeader | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol : null;
  const name = typeof value.name === "string" ? value.name : null;
  const changePercent =
    typeof value.changePercent === "number" && Number.isFinite(value.changePercent)
      ? value.changePercent
      : null;
  if (!symbol || !name || changePercent === null) return null;
  return { symbol, name, changePercent };
}

function parseMapBins(value: unknown): MarketMapBin[] {
  const bins: MarketMapBin[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!isRecord(entry)) continue;
      const bucket =
        typeof entry.bucket === "string"
          ? entry.bucket
          : typeof entry.label === "string"
            ? entry.label
            : null;
      const count = nonNegativeOrNull(entry.count);
      if (bucket && count !== null) bins.push({ bucket, count });
    }
  } else if (isRecord(value)) {
    for (const [bucket, count] of Object.entries(value)) {
      const parsed = nonNegativeOrNull(count);
      if (parsed !== null) bins.push({ bucket, count: parsed });
    }
  }
  return bins;
}

/**
 * Parses the whole-market map defensively.
 *
 * One malformed node/industry is dropped, an empty group is discarded, and a
 * payload without any usable group degrades to `unavailable` so the desk keeps
 * its last known-good fallback instead of painting an empty market.
 */
export function parseMarketMap(payload: unknown): MarketMapResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed map payload." };
  if (payload.status === "unavailable") {
    return {
      status: "unavailable",
      note: typeof payload.note === "string" ? payload.note : "Market map unavailable.",
    };
  }
  if (payload.status !== "ok" || !isRecord(payload.data)) {
    return { status: "unavailable", note: "Malformed map payload." };
  }
  const data = payload.data;

  const groups: MarketMapGroup[] = [];
  if (Array.isArray(data.groups)) {
    for (const entry of data.groups) {
      if (!isRecord(entry)) continue;
      const industry =
        typeof entry.industry === "string" && entry.industry.length > 0 ? entry.industry : null;
      if (!industry || !Array.isArray(entry.nodes)) continue;
      const nodes: MarketMapNode[] = [];
      for (const node of entry.nodes) {
        const parsed = parseMapNode(node);
        if (parsed) nodes.push(parsed);
      }
      if (nodes.length === 0) continue;
      groups.push({
        industry,
        changePercent:
          typeof entry.changePercent === "number" && Number.isFinite(entry.changePercent)
            ? entry.changePercent
            : nodes.reduce((sum, node) => sum + node.changePercent, 0) / nodes.length,
        nodes,
      });
    }
  }
  if (groups.length === 0) return { status: "unavailable", note: "Map payload has no nodes." };

  const industries: MarketMapIndustry[] = [];
  if (Array.isArray(data.industries)) {
    for (const entry of data.industries) {
      if (!isRecord(entry)) continue;
      const industry =
        typeof entry.industry === "string" && entry.industry.length > 0 ? entry.industry : null;
      if (!industry) continue;
      industries.push({
        industry,
        changePercent:
          typeof entry.changePercent === "number" && Number.isFinite(entry.changePercent)
            ? entry.changePercent
            : 0,
        // The contract prints `nodes` as a count; an array is accepted too so a
        // payload that embeds the group nodes keeps its ranking size.
        nodeCount:
          nonNegativeOrNull(entry.nodes) ??
          (Array.isArray(entry.nodes) ? entry.nodes.length : null) ??
          nonNegativeOrNull(entry.nodeCount) ??
          0,
        leader: parseMapLeader(entry.leader),
      });
    }
  }

  const breadthSource = isRecord(data.breadth) ? data.breadth : {};
  const breadth: MarketMapBreadthData = {
    bins: parseMapBins(breadthSource.bins),
    up: nonNegativeOrNull(breadthSource.up) ?? 0,
    down: nonNegativeOrNull(breadthSource.down) ?? 0,
    flat: nonNegativeOrNull(breadthSource.flat) ?? 0,
  };

  const nodeTotal = groups.reduce((sum, group) => sum + group.nodes.length, 0);
  const covered = nonNegativeOrNull(data.covered);
  return {
    status: "ok",
    data: {
      asOf: typeof data.asOf === "string" ? data.asOf : "",
      source: typeof data.source === "string" ? data.source : "stored",
      groups,
      breadth,
      industries,
      // `total` is the whole-market denominator of `breadth` (≈5,930 on the
      // live snapshot); it is deliberately not clamped to the painted nodes.
      total: Math.max(nonNegativeOrNull(data.total) ?? nodeTotal, nodeTotal),
      covered:
        covered !== null
          ? Math.min(covered, nodeTotal)
          : countNodesWithIndustry(groups, industries),
      weightBasis: parseWeightBasis(data.weightBasis),
    },
  };
}

/**
 * Nodes that carry an industry classification.
 *
 * The payload reports `covered` directly once the live snapshot is deployed; on
 * the older stored map every node was grouped under an industry (the unclassified
 * ones land in 「其他」), so the fallback is the painted node count rather than 0.
 */
function countNodesWithIndustry(
  groups: readonly MarketMapGroup[],
  industries: readonly MarketMapIndustry[],
): number {
  if (industries.length === 0) return 0;
  return groups.reduce((sum, group) => sum + group.nodes.length, 0);
}

/**
 * Options of {@link marketMapQuery}.
 *
 * `weight` is what the client asks the route to weight areas by (the backend
 * defaults to `marketCap`); `limit` is the row budget (`/market/map` accepts
 * 100–800). Both are echoed in the query key so switching universes, weights or
 * node budgets is a separate cache entry, not a silent overwrite.
 */
export interface MarketMapQueryOptions extends LiveQueryOptions {
  staleTime?: number;
  weight?: MarketMapWeightBasis;
  limit?: number;
}

/** Default node budget of the map (the route's own default). */
export const MARKET_MAP_DEFAULT_LIMIT = 300;

/**
 * Whole-market Shenwan map (`GET /api/v1/market/map?universe=cn&weight=marketCap&limit=300`).
 *
 * Read through `fetch` rather than the generated RPC client for the same
 * deploy-skew reason as the treemap/sparkline routes: a 404 is a normal
 * "industry sync not done yet" answer, not a page error. The caller owns the
 * cadence (5 s while the A-share session is live) and the fallback. Unknown
 * query parameters are ignored by the older route, so the extra `weight`/`limit`
 * fields degrade to today's payload instead of failing the request.
 */
const marketMapQuery = (universe = "cn", options?: MarketMapQueryOptions) => {
  const weight = options?.weight ?? "marketCap";
  const limit = options?.limit ?? MARKET_MAP_DEFAULT_LIMIT;
  return queryOptions({
    queryKey: ["market", "map", universe, weight, limit],
    queryFn: async (): Promise<MarketMapResponse> => {
      try {
        const params = new URLSearchParams({
          universe,
          weight,
          limit: String(limit),
        });
        const response = await fetch(`${API_URL}/api/v1/market/map?${params.toString()}`, {
          credentials: "include",
        });
        if (!response.ok) {
          return {
            status: "unavailable",
            note: `HTTP ${response.status}`,
            ...(response.status === 404 ? { notDeployed: true } : {}),
          };
        }
        return parseMarketMap(await response.json().catch(() => null));
      } catch (error) {
        return {
          status: "unavailable",
          note: error instanceof Error ? error.message : "request failed",
        };
      }
    },
    staleTime: options?.staleTime ?? 10_000,
    retry: 1,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? false,
  });
};

export type PaperAccountDetail = Awaited<ReturnType<typeof fetchPaperAccountDetail>>;
export type PaperAccount = PaperAccountDetail["account"];
export type PaperNavPoint = PaperAccountDetail["nav"][number];
export type PaperFill = PaperAccountDetail["fills"][number];
export type PaperGateResult = PaperAccountDetail["gates"]["paper"];
/** One persisted GATE 02/03 verdict (`gateRecords`); null when never applied. */
export type PaperGateRecord = NonNullable<PaperAccountDetail["gateRecords"]["paper"]>;
/** Result of `POST .../apply-gate`; `transition` is set only on a real promotion. */
export type ApplyPaperGateResult = Awaited<ReturnType<typeof applyPaperGate>>;

/** `GET /api/v1/risk` payload: kill switch, limits and the read instant. */
export type RiskStatus = Awaited<ReturnType<typeof fetchRiskStatus>>;
export type KillSwitchState = RiskStatus["killSwitch"];
export type RiskLimits = RiskStatus["limits"];
/** Freeze/reset response: the resulting state plus whether anything changed. */
export type KillSwitchMutation = Awaited<ReturnType<typeof freezeRisk>>;
/** Pure pre-trade check result: violations, ordered breaker actions, `halted`. */
export type RiskCheckResult = Awaited<ReturnType<typeof runRiskCheck>>;
export type RiskViolation = RiskCheckResult["violations"][number];
export type RiskAction = RiskCheckResult["actions"][number];

/** Attribution envelope (always present, even when `status` is `unavailable`). */
export type AttributionResponseBody = Awaited<ReturnType<typeof fetchAttribution>>;
/** The `ok` payload; only valid when `response.status === "ok"`. */
export type AttributionReport = NonNullable<AttributionResponseBody["data"]>;
export type AttributionSegment = AttributionReport["segments"][number];

/** Alpha-decay envelope; `data` is absent when the evidence is too thin. */
export type AlphaDecayResponseBody = Awaited<ReturnType<typeof fetchAlphaDecay>>;
export type AlphaDecayReport = NonNullable<AlphaDecayResponseBody["data"]>;

export {
  agentSessionBudgetQuery,
  alphaDecayQuery,
  applyPaperGate,
  attributionQuery,
  auditLogQuery,
  candlesQuery,
  createPaperAccount,
  dailyReviewHistoryQuery,
  dailyReviewQuery,
  datasourceProbesQuery,
  depthQuery,
  derivePaperPortfolio,
  freezeRisk,
  indexQuotesQuery,
  indicatorsQuery,
  instrumentProfileQuery,
  instrumentQuery,
  instrumentsQuery,
  intradayQuery,
  marketBoardsQuery,
  marketMapQuery,
  marketPoolsQuery,
  marketSparklineQuery,
  marketsQuery,
  marketTreemapQuery,
  minuteBarsQuery,
  overviewQuery,
  paperAccountDetailQuery,
  paperPortfolioName,
  paperPortfolioSnapshotQuery,
  quotesQuery,
  registryQuery,
  resetRisk,
  riskStatusQuery,
  runRiskCheck,
  saveDailyReview,
  savePaperFill,
  savePaperNav,
  strategyGraveyardQuery,
  strategyStateQuery,
  usageQuery,
  watchlistsQuery,
};
