import type { Candle } from "@epoch/core";
import { type CostModel, canFill, impactBps, realisedVolatility, tradeCostRate } from "./costs";

export interface ExecutionConfig {
  capital: number;
  lotSize: number;
  priceLimitPct: number | null;
  costs: CostModel;
  /** Average daily notional in CNY, used for the participation cap. */
  averageDailyNotional?: number | null;
}

export interface SimulatedTrade {
  side: "buy" | "sell";
  time: string;
  price: number;
  quantity: number;
  notional: number;
  fee: number;
  impactBps: number;
  reason?: "signal" | "blocked";
}

export interface SimulationResult {
  /** Net simple returns per bar inside the window (first bar is 0). */
  returns: number[];
  equity: number[];
  trades: SimulatedTrade[];
  blockedBuys: number;
  blockedSells: number;
  /** Sum of |position change| in notional / capital, a turnover proxy. */
  turnover: number;
  averageExposure: number;
  grossReturn: number;
  netReturn: number;
  costDragBps: number;
}

export interface Window {
  start: number;
  end: number;
}

/**
 * Long-only simulator with A-share frictions.
 *
 * Signals are read from `exposure[i - 1]` (the previous close) and executed at
 * `candles[i].open`, so a signal can never trade on the bar that produced it.
 * Limit-up opens block buys, limit-down opens block sells, and order size is
 * capped at `participationCap × ADV`.
 */
export function simulateWindow(
  candles: readonly Candle[],
  exposure: readonly number[],
  window: Window,
  config: ExecutionConfig,
): SimulationResult {
  const start = Math.max(1, window.start);
  const end = Math.min(candles.length, window.end);
  if (end - start < 2) {
    return {
      returns: [],
      equity: [],
      trades: [],
      blockedBuys: 0,
      blockedSells: 0,
      turnover: 0,
      averageExposure: 0,
      grossReturn: 0,
      netReturn: 0,
      costDragBps: 0,
    };
  }

  let cash = config.capital;
  let quantity = 0;
  let lastEquity = config.capital;
  let grossEquity = config.capital;
  let turnover = 0;
  let exposureSum = 0;
  let blockedBuys = 0;
  let blockedSells = 0;

  const returns: number[] = [];
  const equity: number[] = [];
  const trades: SimulatedTrade[] = [];

  for (let index = start; index < end; index += 1) {
    const candle = candles[index];
    const previous = candles[index - 1];
    if (!candle || !previous) continue;

    const target = exposure[index - 1] ?? 0;

    if (target > 0 && quantity === 0) {
      if (!canFill(previous.close, candle.open, "buy", config.priceLimitPct)) {
        blockedBuys += 1;
      } else {
        const volatility = realisedVolatility(candles, index - 1);
        const budget = Math.min(cash, config.capital);
        const advCap = config.averageDailyNotional
          ? config.averageDailyNotional * config.costs.participationCap
          : Number.POSITIVE_INFINITY;
        const notionalCap = Math.min(budget, advCap);
        const impact = impactBps(
          notionalCap,
          config.averageDailyNotional,
          volatility,
          config.costs.impactCoefficient,
        );
        const costRate = tradeCostRate("buy", config.costs, impact);
        const price = candle.open * (1 + costRate);
        const lots = Math.floor(notionalCap / price / config.lotSize);
        if (lots > 0) {
          const filled = lots * config.lotSize;
          const notional = filled * price;
          const commission = Math.max(
            config.costs.minCommission,
            (notional * config.costs.commissionBps) / 10_000,
          );
          const transfer = (notional * config.costs.transferFeeBps) / 10_000;
          const fee = commission + transfer;
          cash -= notional + fee;
          quantity = filled;
          turnover += notional / config.capital;
          trades.push({
            side: "buy",
            time: candle.time,
            price,
            quantity: filled,
            notional,
            fee,
            impactBps: impact,
            reason: "signal",
          });
        }
      }
    } else if (target <= 0 && quantity > 0) {
      if (!canFill(previous.close, candle.open, "sell", config.priceLimitPct)) {
        blockedSells += 1;
      } else {
        const volatility = realisedVolatility(candles, index - 1);
        const notional = quantity * candle.open;
        const impact = impactBps(
          notional,
          config.averageDailyNotional,
          volatility,
          config.costs.impactCoefficient,
        );
        const costRate = tradeCostRate("sell", config.costs, impact);
        const price = candle.open * (1 - costRate);
        const gross = quantity * price;
        const commission = Math.max(
          config.costs.minCommission,
          (gross * config.costs.commissionBps) / 10_000,
        );
        const transfer = (gross * config.costs.transferFeeBps) / 10_000;
        const stamp = (gross * config.costs.stampDutyBps) / 10_000;
        const fee = commission + transfer + stamp;
        cash += gross - fee;
        turnover += gross / config.capital;
        trades.push({
          side: "sell",
          time: candle.time,
          price,
          quantity,
          notional: gross,
          fee,
          impactBps: impact,
          reason: "signal",
        });
        quantity = 0;
      }
    }

    const markToMarket = cash + quantity * candle.close;
    const grossMark = config.capital * (candle.close / (candles[start]?.open ?? candle.open));
    grossEquity = grossMark;
    returns.push(lastEquity > 0 ? markToMarket / lastEquity - 1 : 0);
    equity.push(markToMarket);
    exposureSum += quantity > 0 ? 1 : 0;
    lastEquity = markToMarket;
  }

  const netReturn = lastEquity / config.capital - 1;
  const grossReturn = grossEquity / config.capital - 1;
  const bars = Math.max(1, equity.length);

  return {
    returns,
    equity,
    trades,
    blockedBuys,
    blockedSells,
    turnover,
    averageExposure: exposureSum / bars,
    grossReturn,
    netReturn,
    costDragBps: (grossReturn - netReturn) * 10_000,
  };
}
