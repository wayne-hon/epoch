import type { Candle } from "@epoch/core";
import {
  affordableShares,
  type CostModel,
  canFill,
  cashFee,
  impactBps,
  realisedVolatility,
} from "./costs";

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
 * Limit-up opens block buys, limit-down opens block sells, and each side's
 * notional is capped at `participationCap × trailing ADV`. Commission is cash
 * charged once; slippage and market impact are execution-price adjustments.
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
  let drag = 0;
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
    if ((target > 0 && quantity === 0) || (target <= 0 && quantity > 0)) {
      if (
        !(candle.volume > 0 && candle.open > 0 && previous.close > 0) ||
        !canFill(previous.close, candle.open, quantity ? "sell" : "buy", config.priceLimitPct)
      ) {
        if (quantity) blockedSells++;
        else blockedBuys++;
      } else {
        // The API never supplies a full-sample ADV. A caller may supply a fixed ex-ante cap.
        const history = candles.slice(Math.max(0, index - 20), index);
        const adv =
          config.averageDailyNotional ??
          (history.length
            ? history.reduce((sum, bar) => sum + bar.close * bar.volume, 0) / history.length
            : 0);
        const volatility = realisedVolatility(candles, index - 1);
        const side = quantity ? "sell" : "buy";
        const advCap = adv * config.costs.participationCap;
        const budget = Math.min(cash, config.capital, advCap);
        const impact = impactBps(
          quantity ? Math.min(quantity * candle.open, advCap) : budget,
          adv,
          volatility,
          config.costs.impactCoefficient,
        );
        const friction = (config.costs.slippageBps + impact) / 10000;
        const price = candle.open * (1 + (quantity ? -friction : friction));
        if (!(price > 0)) throw new RangeError("Invalid execution price");
        const filled = quantity
          ? Math.min(quantity, Math.floor(advCap / price / config.lotSize) * config.lotSize)
          : affordableShares(budget, price, config.lotSize, config.costs);
        if (filled > 0) {
          const notional = filled * price;
          const fee = cashFee(side, notional, config.costs);
          cash += (quantity ? notional : -notional) - fee;
          drag += fee + filled * Math.abs(price - candle.open);
          quantity = quantity ? quantity - filled : filled;
          turnover += notional / config.capital;
          trades.push({
            side,
            time: candle.time,
            price,
            quantity: filled,
            notional,
            fee,
            impactBps: impact,
            reason: "signal",
          });
        } else if (quantity > 0) blockedSells++;
        else blockedBuys++;
      }
    }

    const markToMarket = cash + quantity * candle.close;
    returns.push(lastEquity > 0 ? markToMarket / lastEquity - 1 : 0);
    equity.push(markToMarket);
    exposureSum += quantity > 0 ? 1 : 0;
    lastEquity = markToMarket;
  }

  const netReturn = lastEquity / config.capital - 1;
  const grossReturn = netReturn + drag / config.capital;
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
