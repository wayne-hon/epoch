import { dateKeyUtc, isMarketTradingDay } from "./calendar";
import { cnMarket } from "./cn";
import { getMarketSessionStatus } from "./registry";
import type { MarketSessionState } from "./types";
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
    live:
      status.status === "open" || (market === "cn" && isLivePhase(status.status, status.localTime)),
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

/** Before continuous trading starts, the new session cannot have a limit-up pool yet. */
export function latestPoolDay(now = new Date(), definition = cnMarket.definition) {
  const local = new Date(now.getTime() + 28800000);
  if (local.getUTCHours() * 60 + local.getUTCMinutes() < 570)
    local.setUTCDate(local.getUTCDate() - 1);
  for (let i = 0; i < 45; i++) {
    if (isMarketTradingDay(local, definition)) return dateKeyUtc(local);
    local.setUTCDate(local.getUTCDate() - 1);
  }
  throw new Error("No recent pool session");
}
