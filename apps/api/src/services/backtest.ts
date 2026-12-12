import type { BacktestRequest, BacktestResult, Interval } from "@epoch/core";
import { runBacktest, smaCrossStrategy } from "@epoch/core";
import { type Db, findInstrumentBySymbol } from "@epoch/db";
import { notFound, unprocessable } from "../lib/errors";
import { getCandleSeries } from "./market";

const PERIODS_PER_YEAR: Record<Interval, number> = {
  "1h": 252 * 7,
  "1d": 252,
  "1w": 52,
  "1M": 12,
};

export async function executeBacktest(db: Db, request: BacktestRequest): Promise<BacktestResult> {
  const instrument = await findInstrumentBySymbol(db, request.symbol);
  if (!instrument) throw notFound(`Unknown instrument "${request.symbol}"`);

  const candles = await getCandleSeries(db, request.symbol, request.interval, 2_000);
  const strategy = smaCrossStrategy(request.strategy.fast, request.strategy.slow);

  if (candles.length < strategy.slow + 2) {
    throw unprocessable(
      `Not enough history for a ${strategy.slow}-bar slow average (${candles.length} bars available)`,
    );
  }

  const run = runBacktest(candles, strategy, {
    initialCapital: request.initialCapital,
    feeBps: request.feeBps,
    slippageBps: request.slippageBps,
    periodsPerYear: PERIODS_PER_YEAR[request.interval],
    lotSize: instrument.lotSize,
  });

  return {
    symbol: instrument.symbol,
    currency: instrument.currency,
    interval: request.interval,
    strategy: { name: strategy.name, fast: strategy.fast, slow: strategy.slow },
    period: {
      from: (candles[0] as { time: string }).time,
      to: (candles.at(-1) as { time: string }).time,
      bars: candles.length,
    },
    metrics: run.metrics,
    equityCurve: run.equityCurve,
    trades: run.trades,
  };
}
