import { z } from "zod";

/**
 * The wire contract of the platform.
 *
 * Everything that crosses a process boundary (HTTP, database rows, cache
 * entries, jobs) is described by a Zod schema here first; TypeScript types are
 * inferred from those schemas. One source of truth, zero drift.
 */

export const IntervalSchema = z.enum(["1h", "1d", "1w", "1M"]);
export type Interval = z.infer<typeof IntervalSchema>;

export const AssetClassSchema = z.enum([
  "equity",
  "etf",
  "index",
  "crypto",
  "fx",
  "fund",
  "futures",
]);
export type AssetClass = z.infer<typeof AssetClassSchema>;

const IsoDateSchema = z.iso.datetime({ offset: true });

export const CandleSchema = z.object({
  time: IsoDateSchema,
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().nonnegative(),
});
export type Candle = z.infer<typeof CandleSchema>;

export const InstrumentSchema = z.object({
  id: z.uuid(),
  symbol: z.string().min(1),
  name: z.string().min(1),
  market: z.string().min(1),
  exchange: z.string().min(1),
  board: z.string().nullable(),
  currency: z.string().length(3),
  assetClass: AssetClassSchema,
  sector: z.string().nullable(),
  country: z.string().length(2).nullable(),
  sharesOutstanding: z.number().nullable(),
  lotSize: z.number().int().positive(),
  priceLimitPct: z.number().nonnegative().nullable(),
  createdAt: IsoDateSchema,
});
export type Instrument = z.infer<typeof InstrumentSchema>;

export const QuoteSchema = z.object({
  price: z.number(),
  previousClose: z.number(),
  change: z.number(),
  changePercent: z.number(),
  dayHigh: z.number(),
  dayLow: z.number(),
  volume: z.number().nonnegative(),
  updatedAt: IsoDateSchema,
});
export type Quote = z.infer<typeof QuoteSchema>;

export const InstrumentSummarySchema = InstrumentSchema.extend({
  quote: QuoteSchema,
  /** Normalised close prices used to render inline sparklines. */
  sparkline: z.array(z.number()).max(256),
});
export type InstrumentSummary = z.infer<typeof InstrumentSummarySchema>;

export const InstrumentDetailSchema = InstrumentSummarySchema.extend({
  stats: z.object({
    open: z.number(),
    high: z.number(),
    low: z.number(),
    previousClose: z.number(),
    /** 52-week high; `null` when the store has no daily bars for the symbol yet. */
    fiftyTwoWeekHigh: z.number().nullable(),
    /** 52-week low; `null` when the store has no daily bars for the symbol yet. */
    fiftyTwoWeekLow: z.number().nullable(),
    averageVolume30d: z.number(),
    marketCap: z.number().nullable(),
    /** 30-day annualised volatility; `null` without enough bars. */
    volatility30d: z.number().nullable(),
    /** Year-to-date change; `null` when no previous-year base exists in the store. */
    changeYtd: z.number().nullable(),
  }),
  description: z.string().nullable(),
});
export type InstrumentDetail = z.infer<typeof InstrumentDetailSchema>;

export const IndicatorPointSchema = z.object({
  time: IsoDateSchema,
  value: z.number(),
});
export type IndicatorPoint = z.infer<typeof IndicatorPointSchema>;

export const MacdSeriesSchema = z.object({
  macd: z.array(IndicatorPointSchema),
  signal: z.array(IndicatorPointSchema),
  histogram: z.array(IndicatorPointSchema),
});
export type MacdSeries = z.infer<typeof MacdSeriesSchema>;

export const IndicatorSeriesSchema = z.object({
  symbol: z.string(),
  interval: IntervalSchema,
  overlays: z.object({
    sma20: z.array(IndicatorPointSchema),
    sma50: z.array(IndicatorPointSchema),
    sma200: z.array(IndicatorPointSchema),
  }),
  oscillators: z.object({
    rsi14: z.array(IndicatorPointSchema),
  }),
  macd: MacdSeriesSchema,
});
export type IndicatorSeries = z.infer<typeof IndicatorSeriesSchema>;

export const MarketBreadthSchema = z.object({
  advancing: z.number().int(),
  declining: z.number().int(),
  unchanged: z.number().int(),
  advanceDeclineRatio: z.number(),
});
export type MarketBreadth = z.infer<typeof MarketBreadthSchema>;

export const MarketOverviewSchema = z.object({
  asOf: IsoDateSchema,
  market: z.string().min(1),
  session: z.object({
    status: z.enum(["pre", "open", "post", "closed"]),
    label: z.string(),
    nextEventAt: IsoDateSchema.nullable(),
  }),
  indices: z.array(InstrumentSummarySchema),
  watchlist: z.array(InstrumentSummarySchema),
  movers: z.object({
    gainers: z.array(InstrumentSummarySchema),
    losers: z.array(InstrumentSummarySchema),
  }),
  breadth: MarketBreadthSchema,
  totals: z.object({
    trackedInstruments: z.number().int(),
    totalVolume: z.number(),
  }),
});
export type MarketOverview = z.infer<typeof MarketOverviewSchema>;

export const BacktestRequestSchema = z.object({
  symbol: z.string().min(1),
  interval: IntervalSchema.default("1d"),
  strategy: z
    .object({
      type: z.literal("sma_cross"),
      fast: z.number().int().min(2).max(200).default(20),
      slow: z.number().int().min(3).max(400).default(50),
    })
    .refine((s) => s.fast < s.slow, {
      message: "fast period must be shorter than slow period",
      path: ["fast"],
    }),
  initialCapital: z.number().positive().max(1_000_000_000).default(1_000_000),
  feeBps: z.number().min(0).max(100).default(5),
  slippageBps: z.number().min(0).max(100).default(2),
});
export type BacktestRequest = z.infer<typeof BacktestRequestSchema>;

export const BacktestTradeSchema = z.object({
  side: z.enum(["buy", "sell"]),
  time: IsoDateSchema,
  price: z.number(),
  quantity: z.number(),
  notional: z.number(),
  fee: z.number(),
});
export type BacktestTrade = z.infer<typeof BacktestTradeSchema>;

export const BacktestMetricsSchema = z.object({
  totalReturn: z.number(),
  cagr: z.number(),
  volatility: z.number(),
  sharpe: z.number(),
  maxDrawdown: z.number(),
  winRate: z.number(),
  exposure: z.number(),
  tradeCount: z.number().int(),
});
export type BacktestMetrics = z.infer<typeof BacktestMetricsSchema>;

export const BacktestResultSchema = z.object({
  symbol: z.string(),
  currency: z.string().length(3),
  interval: IntervalSchema,
  strategy: z.object({ name: z.string(), fast: z.number(), slow: z.number() }),
  period: z.object({ from: IsoDateSchema, to: IsoDateSchema, bars: z.number().int() }),
  metrics: BacktestMetricsSchema,
  equityCurve: z.array(
    z.object({
      time: IsoDateSchema,
      equity: z.number(),
      benchmark: z.number(),
    }),
  ),
  trades: z.array(BacktestTradeSchema),
});
export type BacktestResult = z.infer<typeof BacktestResultSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/** Derive the instrument summary payload type without the quote/sparkline. */
export type InstrumentLike = Pick<
  Instrument,
  | "id"
  | "symbol"
  | "name"
  | "market"
  | "exchange"
  | "board"
  | "currency"
  | "assetClass"
  | "sector"
  | "country"
>;
