import type { Candle } from "@epoch/core";
import { describe, expect, it } from "vitest";
import { A_SHARE_COSTS, affordableShares, cashFee, resolveCosts } from "./costs";
import { type RelayBar, type RelayStock, relayDay, replayRelay } from "./relay";
import { simulateWindow } from "./simulate";

const universe: RelayStock[] = Array.from({ length: 9 }, (_, i) => ({
  symbol: `${String(i + 1).padStart(6, "0")}.${i % 2 ? "SZ" : "SH"}`,
  name: `Equity ${i}`,
  lotSize: 100,
  priceLimitPct: 0.1,
}));
const bar = (close: number, volume = 100_000, arrival = 1): RelayBar => ({
  open: close,
  close,
  volume,
  arrival,
});
function day(date: string) {
  const base = new Map(universe.map((stock) => [stock.symbol, bar(100)]));
  const prior = new Map(
    universe.map((stock, index) => [
      stock.symbol,
      bar(index < 3 ? 106 + index : index < 6 ? 94 - index : 100, 100_000),
    ]),
  );
  const bars = new Map(
    universe.map((stock) => [stock.symbol, bar(prior.get(stock.symbol)!.close)]),
  );
  return relayDay(date, universe, base, prior, bars, {
    capital: 100_000,
    perGroup: 3,
    hold: 1,
    slippageBps: 0,
    participationCap: 0.001,
    timing: "retrospective",
  });
}

describe("short-term relay cohort and execution", () => {
  it("selects prior-session strong, weak and flat activity cohorts only", () => {
    const selected = day("2026-12-14");
    expect(selected.coverageOk).toBe(true);
    expect(selected.picks).toHaveLength(9);
    expect(selected.picks.map((pick) => pick.group)).toEqual([
      "strong",
      "strong",
      "strong",
      "weak",
      "weak",
      "weak",
      "flat",
      "flat",
      "flat",
    ]);
    expect(selected.picks.every((pick) => pick.priorReturn !== null)).toBe(true);
  });

  it("fails closed for a materially incomplete eligible universe", () => {
    const ten = [...universe, { ...universe[0]!, symbol: "000010.SH" }];
    const base = new Map(ten.slice(0, 8).map((s) => [s.symbol, bar(100)]));
    const prior = new Map(ten.slice(0, 8).map((s) => [s.symbol, bar(110)]));
    const result = relayDay("2026-12-14", ten, base, prior, new Map(), {
      capital: 100_000,
      perGroup: 3,
      hold: 1,
      slippageBps: 0,
      participationCap: 0.001,
      timing: "as_known",
    });
    expect(result.coverageOk).toBe(false);
    expect(result.picks).toEqual([]);
  });

  it("measures independent cohorts with T+1 opening exits and actual round-trip fees", () => {
    const days = [day("2026-12-08"), day("2026-12-09"), day("2026-12-10"), day("2026-12-11")];
    const result = replayRelay(days, {
      capital: 100_000,
      perGroup: 3,
      hold: 1,
      slippageBps: 0,
      participationCap: 0.001,
      timing: "retrospective",
    });
    for (const group of result.summary.groups) {
      expect(group.filledDays).toBe(2);
      expect(group.closed).toBe(6);
      expect(group.open).toBe(0);
      expect(group.net).toBeLessThan(0);
      expect(group.gross).toBeCloseTo(0, 3);
      expect(group.costBps).toBeGreaterThan(0);
    }
    expect(result.summary.strongMinusFlat).not.toBeNull();
  });

  it("solves affordability with minimum commission and does not double charge it as slippage", () => {
    const costs = resolveCosts({ slippageBps: 0, impactCoefficient: 0 });
    const shares = affordableShares(10_000, 10, 100, costs);
    expect(shares).toBe(900);
    expect(cashFee("buy", shares * 10, costs)).toBeGreaterThanOrEqual(5);
    const candles: Candle[] = Array.from({ length: 24 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
      open: i === 22 ? 20 : 10,
      high: 20,
      low: 9,
      close: i === 22 ? 20 : 10,
      volume: 100_000,
    }));
    const exposure = Array.from({ length: candles.length }, (_, i) => (i < 21 ? 1 : 0));
    const result = simulateWindow(
      candles,
      exposure,
      { start: 20, end: 24 },
      {
        capital: 10_000,
        lotSize: 100,
        priceLimitPct: null,
        costs: { ...A_SHARE_COSTS, slippageBps: 0, impactCoefficient: 0, participationCap: 0.1 },
        averageDailyNotional: 100_000,
      },
    );
    expect(result.trades.map((trade) => trade.side)).toEqual(["buy", "sell", "sell"]);
    expect(result.trades.map((trade) => trade.quantity)).toEqual([900, 500, 400]);
    expect(result.blockedSells).toBe(0);
    expect(result.netReturn).toBeLessThan(result.grossReturn);
  });
});

const settings = {
  capital: 100000,
  hold: 1,
  perGroup: 3,
  slippageBps: 0,
  participationCap: 0.001,
  timing: "retrospective" as const,
};
it("doesn't replace a missing or limit-up pick, and retains a blocked exit at its last mark", () => {
  const a = day("2026-12-08"),
    b = day("2026-12-09");
  const entry = new Map(a.bars),
    exit = new Map(b.bars);
  entry.delete("000001.SH");
  entry.set("000002.SZ", bar(117.7));
  exit.set("000003.SH", bar(97.2));
  const r = replayRelay(
    [
      { ...a, bars: entry },
      { ...b, bars: exit },
    ],
    settings,
  );
  expect(r.summary.groups[0]).toMatchObject({
    closed: 0,
    open: 1,
    rejected: { limit: 1, missing: 1 },
    delays: { limit: 1 },
    winRate: null,
  });
  expect(r.accounts[0]?.outstanding[0]?.mark).toBe(97.2);
  expect(r.selections[0]?.symbols).toHaveLength(9);
});
it("doesn't resize entries on future volume, waits for exit liquidity and never recycles same-open proceeds", () => {
  const a = day("2026-12-08"),
    b = day("2026-12-09"),
    c = day("2026-12-10"),
    d = day("2026-12-11");
  const thinner = new Map(a.bars);
  thinner.set("000001.SH", bar(106, 1));
  const r = replayRelay([{ ...a, bars: thinner }, b, c, d], settings);
  expect(r.summary.groups[0]).toMatchObject({
    filledDays: 1,
    closed: 3,
    open: 0,
    delays: { capacity: 1 },
    rejected: { occupied: 3 },
  });
  expect(r.accounts[0]?.trades.find((t) => t.symbol === "000001.SH")?.exit).toBe(c.date);
  expect(r.curves[0]?.[1]).toBe(replayRelay([a, b, c, d], settings).curves[0]?.[1]);
});
it("prices a flat round trip at exactly two commissions, transfers and one stamp duty; future volume cannot alter entry", () => {
  const candles = Array.from({ length: 3 }, (_, i) => ({
    time: String(i),
    open: 10,
    close: 10,
    high: 10,
    low: 10,
    volume: 100000,
  }));
  const run = () =>
    simulateWindow(
      candles,
      [1, 0, 0],
      { start: 1, end: 3 },
      { capital: 10000, lotSize: 100, priceLimitPct: 0.1, costs: resolveCosts({ slippageBps: 0 }) },
    );
  const r = run();
  expect(r.grossReturn).toBeCloseTo(0, 10);
  expect(r.equity.at(-1)).toBeCloseTo(10000 - 10 - 0.18 - 4.5, 8);
  candles[2]!.volume = 0;
  expect(run().trades).toEqual([r.trades[0]]);
  expect(run().blockedSells).toEqual(1);
});
