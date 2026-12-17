import { affordableShares, cashFee, resolveCosts } from "./costs";
import { maxDrawdown } from "./numeric";

export const relayGroups = ["strong", "weak", "flat"] as const;
type Group = (typeof relayGroups)[number];
export const relayMinCoverage = 0.9;
export function relayGroup(change: number): Group | null {
  if (change >= 0.05 - 1e-10) return "strong";
  if (change <= -0.05 + 1e-10) return "weak";
  return Math.abs(change) < 0.02 - 1e-10 ? "flat" : null;
}
type Quote = { close: number; volume: number };
export type RelayBar = Quote & { open: number; arrival: number };
export type RelayStock = {
  symbol: string;
  name: string;
  lotSize: number;
  priceLimitPct: number | null;
};
export type RelayConfig = {
  capital: number;
  perGroup: number;
  hold: number;
  slippageBps: number;
  participationCap: number;
  timing: "as_known" | "retrospective";
};

export function relayUniverse(stock: { symbol: string; name: string }) {
  return /^(?:\d{6})\.(SH|SZ)$/.test(stock.symbol) && !/^\*?ST/i.test(stock.name);
}

/** Shared with the intraday review. Inputs stop at the signal close; ties are deterministic. */
export function rankActivity<T extends { symbol: string; name: string }>(
  universe: readonly T[],
  base: ReadonlyMap<string, Quote>,
  prior: ReadonlyMap<string, Quote>,
  perGroup: number,
) {
  const ranked = universe
    .flatMap((stock) => {
      const a = base.get(stock.symbol),
        b = prior.get(stock.symbol);
      if (
        !a ||
        !b ||
        !relayUniverse(stock) ||
        !(a.volume > 0 && b.volume > 0 && a.close > 0 && b.close > 0)
      )
        return [];
      const priorReturn = b.close / a.close - 1;
      const group = relayGroup(priorReturn);
      return group
        ? [
            {
              ...stock,
              priorClose: b.close,
              priorReturn,
              activity: b.volume * a.close,
              priorVolume: b.volume,
              group,
            },
          ]
        : [];
    })
    .sort((a, b) => b.activity - a.activity || a.symbol.localeCompare(b.symbol));
  const buckets = relayGroups.map((group) => ranked.filter((s) => s.group === group));
  return {
    selection: "prior_activity",
    eligible: Object.fromEntries(relayGroups.map((g, i) => [g, buckets[i]!.length])),
    stocks: buckets.flatMap((group) => group.slice(0, perGroup)),
  };
}

type Picked = ReturnType<typeof rankActivity<RelayStock>>["stocks"][number];
export type RelayDay = {
  date: string;
  bars: ReadonlyMap<string, RelayBar>;
  picks: Picked[];
  pairs: number;
  timely: number;
  coverageOk: boolean;
};

// Filter BEFORE ranking. A revised row cannot be used to reconstruct an earlier version.
export function relayCandidates(
  date: string,
  universe: RelayStock[],
  base: ReadonlyMap<string, RelayBar>,
  prior: ReadonlyMap<string, RelayBar>,
  timing: RelayConfig["timing"],
) {
  const cutoff = Date.parse(`${date}T09:15:00+08:00`);
  let pairs = 0,
    timely = 0;
  const available = universe.filter(({ symbol }) => {
    const a = base.get(symbol),
      b = prior.get(symbol);
    if (!a || !b || !(a.volume > 0 && b.volume > 0 && a.close > 0 && b.close > 0)) return false;
    pairs++;
    const known = a.arrival > 0 && b.arrival > 0 && Math.max(a.arrival, b.arrival) < cutoff;
    if (known) timely++;
    return known || timing === "retrospective";
  });
  const coverageOk = universe.length > 0 && available.length >= relayMinCoverage * universe.length;
  return { available, pairs, timely, coverageOk };
}

export function relayDay(
  date: string,
  universe: RelayStock[],
  base: ReadonlyMap<string, RelayBar>,
  prior: ReadonlyMap<string, RelayBar>,
  bars: ReadonlyMap<string, RelayBar>,
  config: RelayConfig,
): RelayDay {
  const { available, pairs, timely, coverageOk } = relayCandidates(
    date,
    universe,
    base,
    prior,
    config.timing,
  );
  const picks = coverageOk ? rankActivity(available, base, prior, config.perGroup).stocks : [];
  return { date, bars, picks, pairs, timely, coverageOk };
}

// Prices are in yuan. Round limits to the nearest cent before comparing the opening print.
function band(close: number, limit: number) {
  return Math.round(close * (1 + limit) * 100 + 1e-8) / 100;
}

function orderShares(symbol: string, quantity: number, lot: number) {
  const star = symbol.startsWith("688");
  const step = star ? 1 : lot;
  const shares = Math.floor(quantity / step) * step;
  return shares >= (star ? 200 : lot) ? shares : 0;
}

function sellShares(symbol: string, capacity: number, held: number, lot: number) {
  const star = symbol.startsWith("688");
  const step = star ? 1 : lot;
  const shares = Math.min(held, Math.floor(capacity / step) * step);
  if (star) return shares >= 200 || (held < 200 && shares === held) ? shares : 0;
  return shares >= lot ? shares : 0;
}

type Position = {
  symbol: string;
  shares: number;
  lot: number;
  previousVolume: number;
  arrival: number;
  limit: number;
  mark: number;
  cost: number;
  proceeds: number;
  entry: string;
  due: number;
};
function portfolio(days: readonly RelayDay[], group: Group, config: RelayConfig) {
  const costs = resolveCosts({
    slippageBps: config.slippageBps,
    participationCap: config.participationCap,
    impactCoefficient: 0,
  });
  const slip = costs.slippageBps / 10000;
  let cash = config.capital,
    drag = 0,
    wins = 0,
    closed = 0,
    filledDays = 0;
  const positions = new Map<string, Position>();
  const rejected = { missing: 0, limit: 0, capacity: 0, metadata: 0, occupied: 0 };
  const delays = { missing: 0, limit: 0, capacity: 0, late: 0 };
  const curve = [cash];
  const trades: { symbol: string; entry: string; exit: string; net: number }[] = [];
  const marks = { stale: 0 };
  for (const [i, day] of days.entries()) {
    const { date, bars } = day;
    const occupied = positions.size > 0;
    for (const p of positions.values()) {
      const b = bars.get(p.symbol);
      const printed = b && b.volume > 0 && b.open > 0;
      if (i >= p.due) {
        if (!printed) delays.missing++;
        else if (
          config.timing === "as_known" &&
          !(p.arrival > 0 && p.arrival < Date.parse(`${date}T09:15:00+08:00`))
        )
          delays.late++;
        else if (b.open <= band(p.mark, -p.limit)) delays.limit++;
        else {
          const fill = sellShares(
            p.symbol,
            p.previousVolume * config.participationCap,
            p.shares,
            p.lot,
          );
          if (fill < p.shares) delays.capacity++;
          if (fill > 0) {
            const gross = fill * b.open;
            const proceeds = gross * (1 - slip);
            const received = proceeds - cashFee("sell", proceeds, costs);
            cash += received;
            drag += gross - received;
            p.shares -= fill;
            p.proceeds += received;
            if (p.shares === 0) {
              closed++;
              if (p.proceeds > p.cost) wins++;
              trades.push({
                symbol: p.symbol,
                entry: p.entry,
                exit: date,
                net: p.proceeds / p.cost - 1,
              });
              positions.delete(p.symbol);
              continue;
            }
          }
        }
      }
      if (printed && b.close > 0) p.mark = b.close;
      else marks.stale++;
      p.previousVolume = printed ? b.volume : 0;
      p.arrival = printed && b.close > 0 ? b.arrival : 0;
    }
    if (day.picks.length) {
      // No same-open reuse of exit proceeds. One missed order never enlarges another.
      const budget = cash / config.perGroup;
      let entered = false;
      for (const s of day.picks) {
        if (s.group !== group) continue;
        if (occupied) {
          rejected.occupied++;
          continue;
        }
        const limit = s.priceLimitPct,
          lot = s.lotSize;
        if (!limit || limit <= 0 || limit >= 1 || !(lot > 0)) {
          rejected.metadata++;
          continue;
        }
        const ceiling = band(s.priorClose, limit);
        const step = s.symbol.startsWith("688") ? 1 : lot;
        const shares = Math.min(
          affordableShares(budget, ceiling * (1 + slip), step, costs),
          orderShares(s.symbol, s.priorVolume * costs.participationCap, lot),
        );
        if (shares < (s.symbol.startsWith("688") ? 200 : lot)) {
          rejected.capacity++;
          continue;
        }
        const b = bars.get(s.symbol);
        if (!b || !(b.volume > 0 && b.open > 0)) {
          rejected.missing++;
          continue;
        }
        if (b.open >= ceiling) {
          rejected.limit++;
          continue;
        }
        const gross = shares * b.open;
        const notional = gross * (1 + slip);
        const cost = notional + cashFee("buy", notional, costs);
        cash -= cost;
        drag += cost - gross;
        entered = true;
        if (!(b.close > 0)) marks.stale++;
        positions.set(s.symbol, {
          symbol: s.symbol,
          shares,
          lot,
          previousVolume: b.volume,
          arrival: b.close > 0 ? b.arrival : 0,
          mark: b.close > 0 ? b.close : b.open,
          cost,
          proceeds: 0,
          entry: date,
          due: i + config.hold,
          limit,
        });
      }
      if (entered) filledDays++;
    }
    curve.push(
      cash + Array.from(positions.values()).reduce((sum, p) => sum + p.shares * p.mark, 0),
    );
  }
  const net = curve.at(-1)! / config.capital - 1;
  const worst = trades.sort((a, b) => a.net - b.net)[0] ?? null;
  return {
    curve,
    trades,
    outstanding: [...positions.values()],
    summary: {
      group,
      net: filledDays ? net : null,
      gross: filledDays ? net + drag / config.capital : null,
      costBps: (drag / config.capital) * 10000,
      drawdown: filledDays ? maxDrawdown(curve) : null,
      filledDays,
      closed,
      winRate: closed ? wins / closed : null,
      rejected,
      delays,
      staleMarks: marks.stale,
      open: positions.size,
      worst,
    },
  };
}

/** Independent cash accounts per group and period. No forced sale at a split or on missing bars. */
export function replayRelay(days: readonly RelayDay[], config: RelayConfig) {
  if (
    !Number.isInteger(config.hold) ||
    config.hold < 1 ||
    config.perGroup < 1 ||
    config.capital <= 0
  )
    throw new RangeError("Invalid relay configuration");
  const scheduled = days.filter(
    (_, i) => i % (config.hold + 1) === 0 && i + config.hold < days.length,
  );
  const valid = scheduled.filter(
    (d) => d.coverageOk && d.picks.length === config.perGroup * relayGroups.length,
  );
  const selected = new Set(valid);
  const tape = days.map((d) => (selected.has(d) ? d : { ...d, picks: [] }));
  const results = relayGroups.map((group) => {
    const { curve, summary, trades, outstanding } = portfolio(tape, group, config);
    const stress = portfolio(tape, group, {
      ...config,
      slippageBps: config.slippageBps + 10,
    }).summary;
    return {
      curve,
      trades,
      outstanding,
      metrics: { ...summary, stressNet: stress.net, stressOpen: stress.open },
    };
  });
  const groups = results.map((r) => r.metrics);
  const [strong, weak, flat] = groups;
  const spread = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);
  // Attribute account P&L by date, not by stock. Removing the best contribution is
  // a concentration diagnostic on this fixed path, not a second simulated strategy.
  function relative(index: number) {
    const a = results[index]!,
      b = results[2]!;
    if (a.metrics.net === null || b.metrics.net === null) return null;
    const daily = days.map(
      (_, i) => (a.curve[i + 1]! - a.curve[i]! - (b.curve[i + 1]! - b.curve[i]!)) / config.capital,
    );
    const best = Math.max(...daily);
    return {
      positiveDays: daily.filter((x) => x > 0).length,
      bestDate: days[daily.indexOf(best)]!.date,
      excludingBest: a.metrics.net - b.metrics.net - best,
      stressSpread: spread(a.metrics.stressNet, b.metrics.stressNet),
    };
  }
  return {
    summary: {
      from: days[0]?.date,
      to: days.at(-1)?.date,
      scheduled: scheduled.length,
      matched: valid.length,
      lowCoverage: scheduled.filter((d) => !d.coverageOk).length,
      groups,
      strongMinusFlat: spread(strong!.net, flat!.net),
      weakMinusFlat: spread(weak!.net, flat!.net),
      strongSensitivity: relative(0),
      weakSensitivity: relative(1),
    },
    curves: results.map((r) => r.curve),
    accounts: results.map((r) => ({
      group: r.metrics.group,
      trades: r.trades,
      outstanding: r.outstanding,
      curve: r.curve,
    })),
    selections: valid.map((d) => ({ date: d.date, symbols: d.picks.map((s) => s.symbol) })),
  };
}
