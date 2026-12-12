import type { MarketInstrumentSeed } from "../markets/types";
import type { Candle, Interval } from "../schemas";

export interface CandleRequest {
  symbol: string;
  interval: Interval;
  from?: Date;
  to?: Date;
  limit?: number;
}

/**
 * What a provider can honestly promise about its feed.
 *
 * Capability declarations are how the query layer decides whether a vendor may
 * back a point-in-time backtest, and how much lag to assume between a bar
 * closing and it becoming observable. They are optional because "unknown" must
 * stay expressible: never assume a feed is PIT or real-time just because it is
 * quiet.
 */
export interface ProviderCapabilities {
  /**
   * True only when the feed can reconstruct what a consumer could actually see
   * at a past instant (survivorship-bias free, revision aware). A deterministic
   * generator qualifies by construction; most vendor feeds do not.
   */
  pointInTime: boolean;
  /** Typical minutes between a bar closing and it becoming queryable here. */
  delayMinutes: number;
  /** Identifier of the underlying feed, e.g. "synthetic" or "tushare". */
  source: string;
  /**
   * ISO-8601 instant at which this declaration was measured. Capabilities drift
   * as vendors change behaviour, so the claim is only valid as of this moment.
   */
  asOf: string;
}

/**
 * The seam between Epoch and the outside world. Implementations are free to
 * hit a REST vendor, a websocket feed, a data lake or a synthetic generator;
 * everything downstream consumes normalised `Candle`s.
 */
export interface MarketDataProvider {
  readonly id: string;
  /** Optional honesty declaration; absent means "unknown", not "unlimited". */
  readonly capabilities?: ProviderCapabilities;
  listInstruments(): Promise<MarketInstrumentSeed[]>;
  getCandles(request: CandleRequest): Promise<Candle[]>;
}
