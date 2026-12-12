import type { InstrumentSummary, MarketSessionState } from "@epoch/core";
import { getMarketSessionStatus } from "@epoch/core";
import { useCallback, useSyncExternalStore } from "react";

/**
 * Live-refresh policy for the market screens.
 *
 * Everything in this module is deliberately free of React Query and of `fetch`
 * so the cadence rules can be unit-tested in a plain Node environment:
 *
 * - `liveIntervalMs` answers "should this region poll right now, and how fast?"
 *   by reusing the exchange calendar from `@epoch/core` — the same calendar the
 *   API uses. A-share sessions are the only live windows; lunch, after hours,
 *   weekends and exchange holidays all return `false`;
 * - `useMarketSession` exposes that calendar to components through one shared
 *   30 s clock, so a page with five live regions still owns a single timer;
 * - `useDocumentVisible` pauses every live query while the tab is hidden and
 *   lets it refetch the moment the tab comes back;
 * - `liveBadgeState` decides the 实时 / 数据延迟 / 已收盘 badge from the payload's
 *   `asOf` instant, so a dead upstream inside a trading session reads as
 *   「数据延迟」 rather than pretending to be live;
 * - `parseQuotes` / `mergeLiveQuotes` keep the batch-quote endpoint (`GET
 *   /api/v1/quotes`) an optional optimisation: an undeployed route degrades to
 *   `unavailable` and the callers fall back to the existing single-symbol /
 *   overview queries.
 */

/** Widgets that can refresh. Each kind maps to its own cadence. */
export type LiveKind =
  | "quote"
  | "depth"
  | "overview"
  | "index"
  | "intraday"
  | "minute-bars"
  | "boards"
  | "pools";

/**
 * Polling cadence per widget while the session is live.
 *
 * `quote`/`depth` are the only 2 s surfaces: the price header and the five-level
 * book are what a trader watches tick by tick. The overview (indices + featured
 * watchlist) is 5 s, today's intraday tape 15 s, and the heavier aggregates
 * (minute bars, board snapshots, pools) 30 s — pools carry a 60 s server cache,
 * so a 30 s client cadence never hits a cold upstream.
 */
export const LIVE_INTERVALS: Readonly<Record<LiveKind, number>> = {
  quote: 2_000,
  depth: 2_000,
  overview: 5_000,
  index: 5_000,
  intraday: 15_000,
  "minute-bars": 30_000,
  boards: 30_000,
  pools: 30_000,
};

/** An `asOf` older than this during a live session renders 「数据延迟」. */
export const LIVE_DELAY_THRESHOLD_MS = 60_000;

/** How often the shared session clock re-reads the exchange calendar. */
export const SESSION_TICK_MS = 30_000;

/** The call auction starts 09:15 (Shanghai); before it a `pre` phase is not live. */
const PRE_OPEN_AUCTION_START_MINUTES = 9 * 60 + 15;

/** Session as the live layer needs it: phase plus a "should we poll?" flag. */
export interface LiveSession {
  status: MarketSessionState;
  /** True inside continuous trading and the 09:15–09:30 call auction. */
  live: boolean;
  /** Exchange-local wall clock, `HH:MM`. */
  localTime: string;
  nextEventAt: string | null;
}

function minutesOfDay(clock: string): number {
  const [hour = "0", minute = "0"] = clock.split(":");
  return Number(hour) * 60 + Number(minute);
}

/**
 * `pre` on a trading day covers everything before the 09:30 open, including the
 * overnight hours; the call auction only starts at 09:15, so polling starts
 * there instead of at midnight. `open` is authoritative in every market (crypto
 * is `alwaysOpen`, so it stays live around the clock).
 */
export function isLivePhase(status: MarketSessionState, localTime: string): boolean {
  if (status === "open") return true;
  if (status !== "pre") return false;
  return minutesOfDay(localTime) >= PRE_OPEN_AUCTION_START_MINUTES;
}

/** Reads the exchange calendar for `market` as a live-layer session. */
export function liveSession(market = "cn", now = new Date()): LiveSession {
  const status = getMarketSessionStatus(market, now);
  return {
    status: status.status,
    live: isLivePhase(status.status, status.localTime),
    localTime: status.localTime,
    nextEventAt: status.nextEventAt,
  };
}

/**
 * Cadence for one widget right now: a number of milliseconds while the market
 * is live, `false` when it is not. Callers pass this straight into TanStack
 * Query's `refetchInterval`, so a closed market schedules nothing at all.
 */
export function liveIntervalMs(market: string, kind: LiveKind, now = new Date()): number | false {
  return liveSession(market, now).live ? LIVE_INTERVALS[kind] : false;
}

/* -------------------------------------------------------------------------- */
/* Live badge                                                                  */
/* -------------------------------------------------------------------------- */

/** Badge tones: green dot, warning dot, grey dot. */
export type LiveBadgeTone = "live" | "delayed" | "closed";

export interface LiveBadgeState {
  tone: LiveBadgeTone;
  /** `asOf` as epoch milliseconds, when the payload carried one. */
  asOfMs: number | null;
  /** Age of the payload at evaluation time; `null` while closed/unknown. */
  staleMs: number | null;
}

/** Parses ISO strings, epoch milliseconds and `Date` into epoch milliseconds. */
export function parseAsOf(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  // Clock-only values (`HH:MM:SS`) carry no date; they cannot be aged reliably.
  if (!/\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * Resolves the badge for one region.
 *
 * - outside a live session → `closed` (grey, with the last update time);
 * - live and `asOf` older than 60 s → `delayed` (warning);
 * - live and fresh (or no `asOf` yet) → `live` (green).
 */
export function liveBadgeState({
  session,
  asOf,
  now = new Date(),
}: {
  session: Pick<LiveSession, "live">;
  asOf?: string | number | Date | null;
  now?: Date;
}): LiveBadgeState {
  const asOfMs = parseAsOf(asOf);
  if (!session.live) return { tone: "closed", asOfMs, staleMs: null };
  if (asOfMs === null) return { tone: "live", asOfMs: null, staleMs: null };
  const staleMs = now.getTime() - asOfMs;
  return {
    tone: staleMs > LIVE_DELAY_THRESHOLD_MS ? "delayed" : "live",
    asOfMs,
    staleMs,
  };
}

/* -------------------------------------------------------------------------- */
/* Shared session clock                                                        */
/* -------------------------------------------------------------------------- */

type Listener = () => void;

const sessionListeners = new Map<string, Set<Listener>>();
const sessionSnapshots = new Map<string, LiveSession>();
let sessionTimer: number | null = null;

function sameSession(left: LiveSession, right: LiveSession): boolean {
  return left.status === right.status && left.live === right.live;
}

function refreshSessions(): void {
  for (const [market, listeners] of sessionListeners) {
    const previous = sessionSnapshots.get(market);
    const next = liveSession(market);
    if (previous && sameSession(previous, next)) continue;
    sessionSnapshots.set(market, next);
    for (const listener of listeners) listener();
  }
}

function ensureSessionTimer(): void {
  // `window` does not exist during SSR (nor in the Node test environment), and
  // the snapshot is only read on the client, so there is nothing to tick there.
  if (typeof window === "undefined" || sessionTimer !== null) return;
  sessionTimer = window.setInterval(refreshSessions, SESSION_TICK_MS);
}

function stopSessionTimerIfIdle(): void {
  if (sessionListeners.size > 0 || sessionTimer === null) return;
  clearInterval(sessionTimer);
  sessionTimer = null;
}

/** Current session snapshot, computed once per market and cached by identity. */
export function marketSessionSnapshot(market: string): LiveSession | null {
  if (typeof window === "undefined") return null;
  const cached = sessionSnapshots.get(market);
  if (cached) return cached;
  const next = liveSession(market);
  sessionSnapshots.set(market, next);
  return next;
}

export function subscribeMarketSession(market: string, listener: Listener): () => void {
  let listeners = sessionListeners.get(market);
  if (!listeners) {
    listeners = new Set();
    sessionListeners.set(market, listeners);
  }
  listeners.add(listener);
  ensureSessionTimer();
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) sessionListeners.delete(market);
    stopSessionTimerIfIdle();
  };
}

/**
 * Shared exchange-session snapshot for one market.
 *
 * Returns `null` until the client has mounted: the server render and the first
 * hydration pass therefore agree on "session unknown", which keeps the markup
 * deterministic while still showing a live badge right after hydration.
 */
export function useMarketSession(market = "cn"): LiveSession | null {
  const subscribe = useCallback(
    (listener: Listener) => subscribeMarketSession(market, listener),
    [market],
  );
  return useSyncExternalStore(
    subscribe,
    () => marketSessionSnapshot(market),
    () => null,
  );
}

/* -------------------------------------------------------------------------- */
/* Document visibility                                                         */
/* -------------------------------------------------------------------------- */

const visibilityListeners = new Set<Listener>();
let visibilityBound = false;

function currentDocument(): Document | null {
  return typeof document === "undefined" ? null : document;
}

function handleVisibilityChange(): void {
  for (const listener of [...visibilityListeners]) listener();
}

/** `true` unless the tab is hidden; SSR-safe (assumes visible, no timer runs). */
export function isDocumentVisible(): boolean {
  const doc = currentDocument();
  return doc ? doc.visibilityState !== "hidden" : true;
}

export function subscribeVisibility(listener: Listener): () => void {
  visibilityListeners.add(listener);
  const doc = currentDocument();
  if (doc && !visibilityBound) {
    doc.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityBound = true;
  }
  return () => {
    visibilityListeners.delete(listener);
    if (visibilityListeners.size === 0 && visibilityBound) {
      currentDocument()?.removeEventListener("visibilitychange", handleVisibilityChange);
      visibilityBound = false;
    }
  };
}

/**
 * Whether the document is currently visible.
 *
 * Live queries use it as `enabled`: hiding the tab disables the observer (so no
 * interval fires and no request is made) and showing it again re-mounts the
 * observer immediately, which refetches right away instead of waiting a cadence.
 */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, isDocumentVisible, () => true);
}

/** Gate consumed by the live query factories (see `lib/queries.ts`). */
export interface LivePolling {
  /** The document is visible; use as `enabled` for the initial read too. */
  visible: boolean;
  session: LiveSession | null;
  /** The exchange session is live (continuous trading or the call auction). */
  live: boolean;
  /** `visible && live`: only then may an interval run. */
  polling: boolean;
  /** Ready-to-use TanStack Query `refetchInterval`; `false` when paused. */
  refetchInterval: number | false;
}

/**
 * One-call live gate for a component.
 *
 * `enabled: polling.visible` keeps the first read happening while closed (a
 * chart still has yesterday's close to draw) but `refetchInterval` is `false`
 * outside a live session, so a closed market, a hidden tab or a lunch break
 * schedules no timer at all.
 */
export function useLivePolling(kind: LiveKind, market = "cn"): LivePolling {
  const visible = useDocumentVisible();
  const session = useMarketSession(market);
  const live = session?.live === true;
  const polling = visible && live;
  return {
    visible,
    session,
    live,
    polling,
    refetchInterval: polling ? LIVE_INTERVALS[kind] : false,
  };
}

/* -------------------------------------------------------------------------- */
/* Batch quotes (`GET /api/v1/quotes?symbols=`)                               */
/* -------------------------------------------------------------------------- */

/** The batch endpoint accepts at most 20 symbols per request. */
export const MAX_BATCH_SYMBOLS = 20;

/** One row of `GET /api/v1/quotes`, as rendered by the header/watchlist. */
export interface QuoteSnapshot {
  symbol: string;
  price: number;
  prevClose?: number;
  change?: number;
  changePercent?: number;
  /** Shares (股), same unit as the rest of the API. */
  volume?: number;
  /** Turnover in CNY (元), when the vendor prints it. */
  amount?: number;
  /** Vendor clock, `HH:MM:SS` (or an ISO instant when the adapter has one). */
  time?: string;
}

/** Parsed batch payload: `quotes` plus the server's snapshot instant. */
export interface QuotesData {
  quotes: QuoteSnapshot[];
  asOf?: string;
}

/**
 * Degradable envelope, exactly like `depthQuery`: `unavailable` is a normal
 * answer while the route rolls out in parallel, never an HTTP error the page
 * has to recover from.
 */
export type QuotesResponse =
  | { status: "ok"; data: QuotesData }
  | { status: "unavailable"; note: string; notDeployed?: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseQuoteRow(value: unknown): QuoteSnapshot | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol : null;
  const price = finiteNumber(value.price);
  if (!symbol || price === null || price <= 0) return null;
  const row: QuoteSnapshot = { symbol, price };
  const prevClose = finiteNumber(value.prevClose);
  if (prevClose !== null && prevClose > 0) row.prevClose = prevClose;
  const change = finiteNumber(value.change);
  if (change !== null) row.change = change;
  const changePercent = finiteNumber(value.changePercent);
  if (changePercent !== null) row.changePercent = changePercent;
  const volume = finiteNumber(value.volume);
  if (volume !== null && volume >= 0) row.volume = volume;
  const amount = finiteNumber(value.amount);
  if (amount !== null && amount >= 0) row.amount = amount;
  if (typeof value.time === "string") row.time = value.time;
  return row;
}

/**
 * Parses the batch payload defensively: one malformed row is dropped instead of
 * failing the whole refresh, and the envelope is validated before use.
 */
export function parseQuotes(payload: unknown): QuotesResponse {
  if (!isRecord(payload)) return { status: "unavailable", note: "Malformed quotes payload." };
  if (payload.status === "unavailable") {
    return {
      status: "unavailable",
      note: typeof payload.note === "string" ? payload.note : "Quotes unavailable.",
    };
  }
  if (payload.status !== "ok" || !isRecord(payload.data) || !Array.isArray(payload.data.quotes)) {
    return { status: "unavailable", note: "Malformed quotes payload." };
  }
  const quotes: QuoteSnapshot[] = [];
  for (const row of payload.data.quotes) {
    const parsed = parseQuoteRow(row);
    if (parsed) quotes.push(parsed);
  }
  const asOf = typeof payload.data.asOf === "string" ? payload.data.asOf : undefined;
  return { status: "ok", data: { quotes, ...(asOf === undefined ? {} : { asOf }) } };
}

/** Index of the batch response by symbol, so merging stays O(n). */
export function quotesBySymbol(quotes: readonly QuoteSnapshot[]): Map<string, QuoteSnapshot> {
  return new Map(quotes.map((quote) => [quote.symbol, quote]));
}

/** Signed change for a batch quote, derived from `prevClose` when omitted. */
export function quoteChange(quote: QuoteSnapshot): { change: number; changePercent: number } {
  const previous = quote.prevClose && quote.prevClose > 0 ? quote.prevClose : null;
  const change = quote.change ?? (previous === null ? 0 : quote.price - previous);
  const changePercent =
    quote.changePercent ?? (previous === null ? 0 : (quote.price - previous) / previous);
  return { change, changePercent };
}

/**
 * Copies a batch quote over an existing instrument summary.
 *
 * The batch contract carries only the fields a header needs; `dayHigh`,
 * `dayLow`, the sparkline and the static instrument fields stay from the
 * original row, so an overview payload plus one batch call renders the same
 * table the overview alone used to render — just fresher.
 */
export function mergeQuote(instrument: InstrumentSummary, quote: QuoteSnapshot): InstrumentSummary {
  const { change, changePercent } = quoteChange(quote);
  return {
    ...instrument,
    quote: {
      ...instrument.quote,
      price: quote.price,
      previousClose: quote.prevClose ?? instrument.quote.previousClose,
      change,
      changePercent,
      volume: quote.volume ?? instrument.quote.volume,
      updatedAt: instrument.quote.updatedAt,
    },
  };
}

/** Applies every matching batch quote to a list, preserving order and identity. */
export function mergeLiveQuotes(
  instruments: readonly InstrumentSummary[],
  quotes: readonly QuoteSnapshot[],
): InstrumentSummary[] {
  if (quotes.length === 0) return [...instruments];
  const bySymbol = quotesBySymbol(quotes);
  return instruments.map((instrument) => {
    const quote = bySymbol.get(instrument.symbol);
    return quote ? mergeQuote(instrument, quote) : instrument;
  });
}

/**
 * True when the batch response covers every requested symbol.
 *
 * The endpoint currently quotes Shanghai/Shenzhen *stocks* only: a request that
 * mixes in an index comes back `ok` with the stocks and silently drops the
 * index rows. Callers use this to detect that partial answer and fall back to
 * the overview query, so a region never keeps painting a stale index as live.
 */
export function isBatchComplete(
  response: QuotesResponse | undefined,
  requested: readonly string[],
): boolean {
  if (response?.status !== "ok") return false;
  const returned = new Set(response.data.quotes.map((quote) => quote.symbol));
  return requested.every((symbol) => returned.has(symbol));
}

/**
 * Freshest instant a live region can claim.
 *
 * Per-row `time` wins over the envelope `asOf` (which is just the fetch
 * instant): a vendor that keeps returning yesterday's print must show up as
 * 「数据延迟」 instead of borrowing the request clock. Falls back to `asOf`, then
 * to the caller's value (e.g. TanStack Query's `dataUpdatedAt`).
 */
export function quotesAsOf(
  response: QuotesResponse | undefined,
  fallback: string | number | null | undefined,
): string | number | null {
  if (response?.status === "ok") {
    let freshest: number | null = null;
    for (const quote of response.data.quotes) {
      const time = parseAsOf(quote.time);
      if (time !== null && (freshest === null || time > freshest)) freshest = time;
    }
    if (freshest !== null) return freshest;
    if (response.data.asOf) return response.data.asOf;
  }
  return fallback ?? null;
}
