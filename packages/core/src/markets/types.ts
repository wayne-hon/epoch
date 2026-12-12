import type { AssetClass } from "../schemas";

/** Fields shared by every synthetic instrument, independent of market. */
export interface InstrumentBase {
  symbol: string;
  name: string;
  exchange: string;
  currency: string;
  assetClass: AssetClass;
  sector: string | null;
  country: string | null;
  sharesOutstanding: number | null;
  description: string;
  /** Price at the anchor date (2022-01-03) used to generate history. */
  startPrice: number;
  annualDrift: number;
  annualVolatility: number;
  baseVolume: number;
  tradesWeekends?: boolean;
}

export interface MarketInstrumentSeed extends InstrumentBase {
  market: string;
  board: string | null;
  lotSize: number;
  /** Daily price limit as a ratio, e.g. 0.1 for A-share main board. */
  priceLimitPct: number | null;
}

export type MarketId = string;

export interface ExchangeDefinition {
  code: string;
  name: string;
  suffix: string;
}

export interface TradingSession {
  /** Local exchange time, "HH:mm". */
  start: string;
  end: string;
  label?: string;
}

export interface MarketDefinition {
  id: MarketId;
  name: string;
  shortName: string;
  description: string;
  timezone: string;
  currency: string;
  locale: string;
  exchanges: ExchangeDefinition[];
  sessions: TradingSession[];
  /** ISO dates (YYYY-MM-DD) when the exchange is closed. */
  holidays: string[];
  indexSymbols: string[];
  benchmarkSymbol: string | null;
  featuredSymbols: string[];
  lotSize: number;
  tPlusOne: boolean;
  defaultPriceLimitPct: number | null;
  /** UTC minutes-of-day where synthetic hourly bars start. */
  hourlyUtcMinutes: number[];
  alwaysOpen?: boolean;
  sortOrder: number;
}

export interface MarketModule {
  definition: MarketDefinition;
  instruments: readonly MarketInstrumentSeed[];
}

export type MarketSessionState = "pre" | "open" | "post" | "closed";

export interface MarketSessionStatus {
  status: MarketSessionState;
  label: string;
  nextEventAt: string | null;
  localTime: string;
  timezone: string;
}
