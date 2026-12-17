import type { Candle } from "@epoch/core";
import { mulberry32 } from "./numeric";

/**
 * Execution frictions for A-shares.
 *
 * Defaults follow the 2026 retail schedule: commission both sides (with a CNY 5
 * minimum), stamp duty on the sell side only, a small transfer fee, explicit
 * slippage and a square-root market-impact term. `participationCap` bounds the
 * order at a fraction of average daily volume, which is what makes backtests of
 * small caps honest.
 */
export interface CostModel {
  commissionBps: number;
  minCommission: number;
  stampDutyBps: number;
  transferFeeBps: number;
  slippageBps: number;
  impactCoefficient: number;
  participationCap: number;
}

export const A_SHARE_COSTS: CostModel = {
  commissionBps: 2.5,
  minCommission: 5,
  stampDutyBps: 5,
  transferFeeBps: 0.1,
  slippageBps: 2,
  impactCoefficient: 0.6,
  participationCap: 0.1,
};

export function resolveCosts(overrides?: Partial<CostModel>): CostModel {
  return { ...A_SHARE_COSTS, ...overrides };
}

export type Side = "buy" | "sell";

/** Cash fees only. Slippage and impact belong in the execution price, not here. */
export function cashFee(side: Side, notional: number, costs: CostModel) {
  if (notional <= 0) return 0;
  return (
    Math.max(costs.minCommission, (notional * costs.commissionBps) / 10000) +
    (notional * (costs.transferFeeBps + (side === "sell" ? costs.stampDutyBps : 0))) / 10000
  );
}

/** Solve both branches of the minimum-commission schedule before rounding down. */
export function affordableShares(budget: number, price: number, lot: number, costs: CostModel) {
  if (!(budget > 0 && price > 0 && lot > 0)) return 0;
  const max = Math.min(
    (budget - costs.minCommission) / (1 + costs.transferFeeBps / 10000),
    budget / (1 + (costs.commissionBps + costs.transferFeeBps) / 10000),
  );
  return Math.max(0, Math.floor(max / (price * lot)) * lot);
}

/**
 * A limit-up open cannot be bought and a limit-down open cannot be sold: the
 * order book is one-sided. The tolerance absorbs float noise.
 */
export function canFill(
  previousClose: number,
  open: number,
  side: Side,
  priceLimitPct: number | null | undefined,
): boolean {
  if (priceLimitPct == null || priceLimitPct <= 0) return true;
  if (previousClose <= 0) return true;
  const change = open / previousClose - 1;
  const tolerance = 1e-6;
  if (side === "buy" && change >= priceLimitPct - tolerance) return false;
  if (side === "sell" && change <= -priceLimitPct + tolerance) return false;
  return true;
}

/**
 * Square-root market impact in basis points: `k · σ · √(Q / ADV)`.
 * Returns 0 when ADV is unknown or the order is tiny.
 */
export function impactBps(
  orderNotional: number,
  averageDailyNotional: number | null | undefined,
  dailyVolatility: number,
  coefficient: number,
): number {
  if (!averageDailyNotional || averageDailyNotional <= 0) return 0;
  if (orderNotional <= 0) return 0;
  const participation = Math.min(1, orderNotional / averageDailyNotional);
  return coefficient * Math.max(dailyVolatility, 0) * Math.sqrt(participation) * 10_000;
}

/** Total one-side cost as a ratio of notional (commission + transfer + stamp + slippage + impact). */
export function tradeCostRate(side: Side, costs: CostModel, impact: number): number {
  const commission = costs.commissionBps / 10_000;
  const transfer = costs.transferFeeBps / 10_000;
  const stamp = side === "sell" ? costs.stampDutyBps / 10_000 : 0;
  const slippage = costs.slippageBps / 10_000;
  return commission + transfer + stamp + slippage + impact / 10_000;
}

/** 20-bar realised volatility of log returns, used as the impact input. */
export function realisedVolatility(
  candles: readonly Candle[],
  index: number,
  lookback = 20,
): number {
  const start = Math.max(1, index - lookback);
  const returns: number[] = [];
  for (let cursor = start; cursor <= index; cursor += 1) {
    const current = candles[cursor];
    const previous = candles[cursor - 1];
    if (!current || !previous || previous.close <= 0) continue;
    returns.push(Math.log(current.close / previous.close));
  }
  if (returns.length < 2) return 0;
  const mu = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mu) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance);
}

/**
 * Zero-alpha surrogate: block-bootstrap the return series and rebuild prices.
 *
 * The result keeps the marginal distribution (fat tails, volatility level) and
 * short-range dependence while destroying the conditional mean. Running the
 * same pipeline on it measures how much Sharpe the pipeline *manufactures*.
 */
export function zeroAlphaPanel(
  candles: readonly Candle[],
  options: { seed?: number; blockSize?: number } = {},
): Candle[] {
  const random = mulberry32(options.seed ?? 0x5eed);
  const blockSize = Math.max(2, Math.floor(options.blockSize ?? 10));

  const logReturns: number[] = [];
  for (let index = 1; index < candles.length; index += 1) {
    const current = candles[index];
    const previous = candles[index - 1];
    if (!current || !previous || previous.close <= 0) {
      logReturns.push(0);
      continue;
    }
    logReturns.push(Math.log(current.close / previous.close));
  }

  const sampled: number[] = [];
  while (sampled.length < logReturns.length) {
    const start = Math.floor(random() * Math.max(1, logReturns.length - blockSize));
    for (let offset = 0; offset < blockSize && sampled.length < logReturns.length; offset += 1) {
      sampled.push(logReturns[start + offset] ?? 0);
    }
  }

  const first = candles[0];
  let price = first?.close ?? 100;
  const out: Candle[] = [];
  for (let index = 0; index < candles.length; index += 1) {
    const source = candles[index];
    if (!source) continue;
    if (index > 0) price *= Math.exp(sampled[index - 1] ?? 0);
    const spread = Math.abs(sampled[index - 1] ?? 0) + 0.004;
    out.push({
      time: source.time,
      open: price * (1 - spread / 3),
      high: price * (1 + spread),
      low: price * (1 - spread),
      close: price,
      volume: source.volume,
    });
  }
  return out;
}
