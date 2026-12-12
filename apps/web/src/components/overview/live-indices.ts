import type { InstrumentSummary } from "@epoch/core";
import {
  LIVE_DELAY_THRESHOLD_MS,
  type LiveSession,
  mergeQuote,
  parseAsOf,
  type QuoteSnapshot,
} from "@/lib/live";

/**
 * Pure derivations behind the live index strip (dashboard + cockpit).
 *
 * The strip has two data sources with different freshness contracts, so the
 * rules that decide "what is this number allowed to claim" are kept here, away
 * from React:
 *
 * - `GET /api/v1/index/quotes` is the realtime feed. A row is only `live` when
 *   it came from this feed **and** carries the vendor's print clock (`time`);
 *   a quote row without a clock is a cached snapshot and renders 「缓存」;
 * - `GET /api/v1/market/overview` stays the fallback (endpoint not deployed,
 *   upstream down, non-A-share market). Its new `live.indices` flag is read
 *   defensively — an older API simply omits it — and a `cached`/`missing`
 *   answer downgrades every overview-only row instead of painting it live.
 *
 * The badge is derived from the print time rather than the request time: a
 * vendor that keeps answering with a ten-minute-old print must read as
 * 「数据延迟」 even though the fetch itself just succeeded.
 */

/** The three A-share indices from the CN market registry, in display order. */
export const INDEX_SYMBOLS = ["000001.SH", "399001.SZ", "399006.SZ"] as const;

/**
 * Index-quote cadence inside a live session.
 *
 * The index feed is one small request for three symbols, so it refreshes at 2 s
 * (the same beat as a single-symbol price header) while the fallback overview —
 * which rebuilds breadth, movers and totals — keeps its 5 s cadence.
 */
export const INDEX_QUOTE_INTERVAL_MS = 2_000;

/** `live.indices` as returned by the overview endpoint (deploy-skew tolerant). */
export type OverviewIndicesLive = "live" | "cached" | "missing";

/** Parsed overview freshness block, when the deployed API sends one. */
export interface OverviewLiveBlock {
  indices: OverviewIndicesLive;
  /** Server-side instant of the quote snapshot, when present. */
  asOf: string | null;
  /** Symbols the API itself flagged as not refreshed. */
  staleSymbols: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses `overview.live` without trusting the wire.
 *
 * The API adding `live` in parallel with this UI means the payload may or may
 * not carry it; anything unrecognised is `null` ("no freshness metadata") rather
 * than an error, so the strip keeps rendering on an older deployment.
 */
export function parseOverviewLive(payload: unknown): OverviewLiveBlock | null {
  if (!isRecord(payload) || !isRecord(payload.live)) return null;
  const indices = payload.live.indices;
  if (indices !== "live" && indices !== "cached" && indices !== "missing") return null;
  const asOf = typeof payload.live.asOf === "string" ? payload.live.asOf : null;
  const staleSymbols = Array.isArray(payload.live.staleSymbols)
    ? payload.live.staleSymbols.filter((symbol): symbol is string => typeof symbol === "string")
    : [];
  return { indices, asOf, staleSymbols };
}

/** Where one row's numbers came from. */
export type IndexQuoteSource = "live" | "cached";

/** One rendered index row plus the freshness metadata the badge needs. */
export interface IndexQuoteRow {
  instrument: InstrumentSummary;
  source: IndexQuoteSource;
  /** Vendor print instant (`ISO-8601`), falling back to the overview clock. */
  time: string | null;
}

/**
 * Applies the realtime index quotes over the overview rows.
 *
 * The overview rows own the static fields (name, currency, sparkline), so the
 * merge reuses `mergeQuote` and only adds the freshness bookkeeping. Rules:
 *
 * - a quote with a `time` is `live` unless the API flagged the symbol stale;
 * - a quote without a `time` is a cached snapshot — it may not claim 实时;
 * - a row the feed did not answer stays on the overview numbers, `live` only
 *   when the API explicitly labelled those indices live.
 */
export function mergeIndexQuotes(
  indices: readonly InstrumentSummary[],
  quotes: readonly QuoteSnapshot[] = [],
  live: OverviewLiveBlock | null = null,
): IndexQuoteRow[] {
  const bySymbol = new Map(quotes.map((quote) => [quote.symbol, quote]));
  const stale = new Set(live?.staleSymbols ?? []);
  const overviewIsLive = live?.indices === "live";
  return indices.map((instrument) => {
    const quote = bySymbol.get(instrument.symbol);
    if (!quote) {
      return {
        instrument,
        source: overviewIsLive ? "live" : "cached",
        time: overviewIsLive
          ? (live?.asOf ?? instrument.quote.updatedAt)
          : instrument.quote.updatedAt,
      };
    }
    return {
      instrument: mergeQuote(instrument, quote),
      source: quote.time !== undefined && !stale.has(instrument.symbol) ? "live" : "cached",
      time: quote.time ?? instrument.quote.updatedAt,
    };
  });
}

const CLOCK_ONLY = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const ISO_CLOCK = /T(\d{2}):(\d{2})(?::(\d{2}))?/;
/** A numeric UTC offset (`+08:00`, `+0800`, `-05:00`) means the wall clock is local. */
const ISO_NUMERIC_OFFSET = /[+-]\d{2}:?\d{2}$/;

/**
 * Turns a quote instant into an `HH:mm:ss` label.
 *
 * Two shapes reach the UI: the batch contract prints ISO-8601 **with the
 * exchange offset** (`2024-09-30T14:32:10+08:00`), so its time part already is
 * the exchange wall clock and must not be converted through the visitor's zone;
 * some adapters print a bare `HH:MM(:SS)` clock. A UTC (`Z`) instant carries no
 * exchange clock, so the call site formats it through the locale formatter
 * instead — `null` here means exactly that.
 */
export function formatQuoteClock(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const clock = CLOCK_ONLY.exec(trimmed);
  if (clock) return `${clock[1]}:${clock[2]}:${clock[3] ?? "00"}`;
  if (ISO_NUMERIC_OFFSET.test(trimmed)) {
    const match = ISO_CLOCK.exec(trimmed);
    if (match) return `${match[1]}:${match[2]}:${match[3] ?? "00"}`;
  }
  return null;
}

/** Age of a quote print in milliseconds; `null` when the instant cannot be aged. */
export function quoteAgeMs(
  value: string | null | undefined,
  now: Date = new Date(),
): number | null {
  const instant = parseAsOf(value);
  if (instant === null) return null;
  return Math.max(0, now.getTime() - instant);
}

/** Badge tones: green dot, warning dot, grey dot (cached), grey dot (closed). */
export type IndexQuoteTone = "live" | "delayed" | "cached" | "closed";

export interface IndexBadgeState {
  tone: IndexQuoteTone;
  /** Age of the print; `null` when it cannot be aged (clock-only value). */
  ageMs: number | null;
}

/**
 * Decides the badge for one index row (or for the whole strip).
 *
 * Order matters: outside a live session *nothing* may render 实时 (grey
 * 「已收盘」 wins), a cached row may not claim freshness, and only a fresh
 * in-session print earns the green dot. A print older than
 * {@link LIVE_DELAY_THRESHOLD_MS} inside the session is 「数据延迟」.
 */
export function indexBadgeState({
  session,
  source,
  time,
  overviewLive = null,
  now = new Date(),
}: {
  session: Pick<LiveSession, "live"> | null;
  source: IndexQuoteSource;
  time?: string | null;
  /** Overview freshness flag, when the caller only has overview rows. */
  overviewLive?: OverviewIndicesLive | null;
  now?: Date;
}): IndexBadgeState {
  const ageMs = quoteAgeMs(time ?? null, now);
  if (session !== null && !session.live) return { tone: "closed", ageMs };
  if (source === "cached" || overviewLive === "cached" || overviewLive === "missing" || !time) {
    return { tone: "cached", ageMs };
  }
  if (ageMs !== null && ageMs > LIVE_DELAY_THRESHOLD_MS) return { tone: "delayed", ageMs };
  return { tone: "live", ageMs };
}

/**
 * Freshest print instant across the strip, as the raw wire value.
 *
 * Used for the strip's own badge and the 「最后更新」 label: the dashboard shows
 * the market's clock, never the request clock.
 */
export function freshestQuoteTime(rows: readonly IndexQuoteRow[]): string | null {
  let freshest: string | null = null;
  let freshestMs: number | null = null;
  for (const row of rows) {
    if (!row.time) continue;
    const instant = parseAsOf(row.time);
    if (instant === null) {
      if (freshest === null) freshest = row.time;
      continue;
    }
    if (freshestMs === null || instant > freshestMs) {
      freshestMs = instant;
      freshest = row.time;
    }
  }
  return freshest;
}

/**
 * Badge for the whole strip: only green when **every** row is realtime.
 *
 * A single cached row (a feed that answered two of three symbols, an index the
 * vendor dropped) downgrades the strip — one stale index must not be hidden
 * behind two fresh ones.
 */
export function indexStripBadge(
  rows: readonly IndexQuoteRow[],
  {
    session,
    now = new Date(),
  }: {
    session: Pick<LiveSession, "live"> | null;
    now?: Date;
  },
): IndexBadgeState | null {
  // The badge needs the exchange calendar; the first (server) render has none.
  if (!session) return null;
  const source: IndexQuoteSource =
    rows.length > 0 && rows.every((row) => row.source === "live") ? "live" : "cached";
  return indexBadgeState({ session, source, time: freshestQuoteTime(rows), now });
}
