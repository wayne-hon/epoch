import { annualizedVolatility, maxDrawdown, returns, sharpeRatio } from "../indicators/volatility";
import type { BacktestMetrics, BacktestTrade, Candle } from "../schemas";
import type { Strategy } from "./strategies";

export interface BacktestOptions {
  initialCapital?: number;
  /** Commission in basis points, charged on both sides. */
  feeBps?: number;
  /** Execution slippage in basis points. */
  slippageBps?: number;
  /** Bars per year for annualisation: 252 (1d), 1764 (1h), 52 (1w), 12 (1M). */
  periodsPerYear?: number;
  /** Minimum tradable lot, e.g. 100 shares for A-shares. Defaults to 1. */
  lotSize?: number;
}

export interface RoundTrip {
  entryTime: string;
  exitTime: string;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  pnl: number;
  returnPct: number;
}

export interface BacktestRun {
  metrics: BacktestMetrics;
  equityCurve: Array<{ time: string; equity: number; benchmark: number }>;
  trades: BacktestTrade[];
  roundTrips: RoundTrip[];
}

const MS_PER_YEAR = 365.25 * 86_400_000;

/**
 * Event-driven, long-only backtester. Signals are evaluated on close and filled
 * on the following open at the configured slippage; fees are charged on
 * notional. The benchmark is a buy-and-hold position in the same instrument.
 */
export function runBacktest(
  candles: readonly Candle[],
  strategy: Strategy,
  options: BacktestOptions = {},
): BacktestRun {
  const initialCapital = options.initialCapital ?? 100_000;
  const feeRate = (options.feeBps ?? 5) / 10_000;
  const slippage = (options.slippageBps ?? 2) / 10_000;
  const periodsPerYear = options.periodsPerYear ?? 252;
  const lotSize = Math.max(1, Math.floor(options.lotSize ?? 1));

  const empty: BacktestRun = {
    metrics: {
      totalReturn: 0,
      cagr: 0,
      volatility: 0,
      sharpe: 0,
      maxDrawdown: 0,
      winRate: 0,
      exposure: 0,
      tradeCount: 0,
    },
    equityCurve: [],
    trades: [],
    roundTrips: [],
  };
  if (candles.length < 2) return empty;

  const targets = strategy.targetExposure(candles);
  const firstClose = (candles[0] as Candle).close;
  const trades: BacktestTrade[] = [];
  const roundTrips: RoundTrip[] = [];
  const equityCurve: BacktestRun["equityCurve"] = [];

  let cash = initialCapital;
  let quantity = 0;
  let barsInMarket = 0;
  let position: {
    quantity: number;
    entryPrice: number;
    entryNotional: number;
    entryFee: number;
    entryTime: string;
  } | null = null;

  const buy = (price: number, time: string): void => {
    const budget = cash / (1 + feeRate);
    const lots = Math.floor(budget / price / lotSize);
    if (lots <= 0) return;
    const filled = lots * lotSize;
    const notional = filled * price;
    const fee = notional * feeRate;
    cash -= notional + fee;
    quantity = filled;
    position = {
      quantity: filled,
      entryPrice: price,
      entryNotional: notional,
      entryFee: fee,
      entryTime: time,
    };
    trades.push({ side: "buy", time, price, quantity: filled, notional, fee });
  };

  const sell = (price: number, time: string): void => {
    if (quantity <= 0) return;
    const notional = quantity * price;
    const fee = notional * feeRate;
    const proceeds = notional - fee;
    cash += proceeds;
    trades.push({ side: "sell", time, price, quantity, notional, fee });

    if (position) {
      const cost = position.entryNotional + position.entryFee;
      const pnl = proceeds - cost;
      roundTrips.push({
        entryTime: position.entryTime,
        exitTime: time,
        entryPrice: position.entryPrice,
        exitPrice: price,
        quantity,
        pnl,
        returnPct: cost === 0 ? 0 : pnl / cost,
      });
    }
    quantity = 0;
    position = null;
  };

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i] as Candle;

    if (i > 0) {
      const target = targets[i - 1] ?? 0;
      if (target > 0 && quantity === 0) {
        buy(candle.open * (1 + slippage), candle.time);
      } else if (target <= 0 && quantity > 0) {
        sell(candle.open * (1 - slippage), candle.time);
      }
    }

    if (quantity > 0) barsInMarket += 1;
    equityCurve.push({
      time: candle.time,
      equity: cash + quantity * candle.close,
      benchmark: initialCapital * (candle.close / firstClose),
    });
  }

  const lastCandle = candles[candles.length - 1] as Candle;
  if (quantity > 0) {
    sell(lastCandle.close * (1 - slippage), lastCandle.time);
    const lastPoint = equityCurve[equityCurve.length - 1];
    if (lastPoint) lastPoint.equity = cash;
  }

  const equityValues = equityCurve.map((point) => point.equity);
  const finalEquity = equityValues[equityValues.length - 1] ?? initialCapital;
  const totalReturn = finalEquity / initialCapital - 1;
  const startMs = new Date((candles[0] as Candle).time).getTime();
  const endMs = new Date(lastCandle.time).getTime();
  const years = Math.max((endMs - startMs) / MS_PER_YEAR, 1 / 365.25);
  const cagr = finalEquity > 0 ? (finalEquity / initialCapital) ** (1 / years) - 1 : -1;

  const periodReturns = returns(equityValues).filter((value): value is number => value != null);
  const wins = roundTrips.filter((trip) => trip.pnl > 0).length;

  return {
    metrics: {
      totalReturn,
      cagr,
      volatility: annualizedVolatility(equityValues, periodsPerYear) || 0,
      sharpe: sharpeRatio(periodReturns, { periodsPerYear }),
      maxDrawdown: maxDrawdown(equityValues),
      winRate: roundTrips.length === 0 ? 0 : wins / roundTrips.length,
      exposure: barsInMarket / candles.length,
      tradeCount: trades.length,
    },
    equityCurve,
    trades,
    roundTrips,
  };
}
