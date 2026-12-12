import { describe, expect, it } from "vitest";
import type { Candle } from "../schemas";
import { runBacktest } from "./engine";
import { smaCrossStrategy } from "./strategies";

function syntheticCandles(length: number): Candle[] {
  return Array.from({ length }, (_, index) => {
    const trend = index * 0.35;
    const wave = Math.sin(index / 5) * 6 + Math.sin(index / 17) * 10;
    const close = 100 + trend + wave;
    return {
      time: new Date(Date.UTC(2024, 0, 1) + index * 86_400_000).toISOString(),
      open: close - 0.4,
      high: close + 1.2,
      low: close - 1.4,
      close,
      volume: 1_000 + index,
    };
  });
}

describe("runBacktest", () => {
  const candles = syntheticCandles(240);

  it("produces a bar-aligned equity curve and a buy-and-hold benchmark", () => {
    const run = runBacktest(candles, smaCrossStrategy(10, 30), { initialCapital: 50_000 });
    expect(run.equityCurve).toHaveLength(candles.length);
    expect(run.equityCurve[0]!.benchmark).toBeCloseTo(50_000);
    expect(run.equityCurve.at(-1)!.benchmark).toBeCloseTo(
      50_000 * (candles.at(-1)!.close / candles[0]!.close),
    );
  });

  it("trades and reports coherent metrics", () => {
    const run = runBacktest(candles, smaCrossStrategy(10, 30));
    expect(run.trades.length).toBeGreaterThan(0);
    expect(run.trades.length % 2).toBe(0);
    expect(run.roundTrips.length).toBeGreaterThan(0);
    expect(run.metrics.tradeCount).toBe(run.trades.length);
    expect(run.metrics.winRate).toBeGreaterThanOrEqual(0);
    expect(run.metrics.winRate).toBeLessThanOrEqual(1);
    expect(run.metrics.exposure).toBeGreaterThan(0);
    expect(run.metrics.exposure).toBeLessThanOrEqual(1);
    expect(run.metrics.maxDrawdown).toBeLessThanOrEqual(0);
    expect(Number.isFinite(run.metrics.sharpe)).toBe(true);
    expect(Number.isFinite(run.metrics.cagr)).toBe(true);
  });

  it("keeps cash untouched before the slow window warms up", () => {
    const run = runBacktest(candles, smaCrossStrategy(20, 60));
    const firstSignalBar = 60;
    const early = run.equityCurve.slice(0, firstSignalBar - 1);
    expect(early.every((point) => point.equity === 100_000)).toBe(true);
  });

  it("charges fees and slippage", () => {
    const free = runBacktest(candles, smaCrossStrategy(10, 30), { feeBps: 0, slippageBps: 0 });
    const costly = runBacktest(candles, smaCrossStrategy(10, 30), { feeBps: 50, slippageBps: 25 });
    expect(costly.metrics.totalReturn).toBeLessThan(free.metrics.totalReturn);
    expect(costly.trades[0]!.fee).toBeGreaterThan(0);
  });

  it("rounds A-share orders down to the board lot", () => {
    const run = runBacktest(candles, smaCrossStrategy(10, 30), { lotSize: 100 });
    const buys = run.trades.filter((trade) => trade.side === "buy");
    expect(buys.length).toBeGreaterThan(0);
    expect(buys.every((trade) => trade.quantity % 100 === 0)).toBe(true);
  });

  it("returns an empty result for insufficient data", () => {
    const run = runBacktest([], smaCrossStrategy(10, 30));
    expect(run.equityCurve).toEqual([]);
    expect(run.metrics.totalReturn).toBe(0);
  });
});
