import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { type Db, schema } from "@epoch/db";
import { type RelayBar, type RelayStock, relayUniverse } from "@epoch/quant";
import { and, asc, eq, gte, lt, lte } from "drizzle-orm";
import { z } from "zod";
import { closedSessions } from "./short-term";
export const relayWindow = {
  end: z.iso
    .date()
    .optional()
    .describe("Last closed Shanghai session, inclusive. Omit for latest closed session."),
  timing: z
    .enum(["retrospective", "as_known"])
    .default("retrospective")
    .describe(
      "as_known: require both signal bars stored before 09:15 Shanghai on entry day; never falls back",
    ),
};
export function relayDates(end: string | undefined, now: number, sessions: number) {
  const dates = closedSessions(end, now, sessions + 2);
  return dates.length === sessions + 2 && dates[0]! >= "2022-01-01" && dates.at(-1)! <= "2026-12-31"
    ? dates
    : null;
}
// Retain only two prior sessions plus the reduced output per day.
export async function readRelayTape<T>(
  db: Db,
  dates: string[],
  now: number,
  signal: AbortSignal | undefined,
  reduce: (
    date: string,
    universe: RelayStock[],
    base: ReadonlyMap<string, RelayBar>,
    prior: ReadonlyMap<string, RelayBar>,
    current: ReadonlyMap<string, RelayBar>,
  ) => T,
) {
  const { instruments: i, candles: c } = schema;
  const universe = (
    await db
      .select({
        id: i.id,
        symbol: i.symbol,
        name: i.name,
        lotSize: i.lotSize,
        priceLimitPct: i.priceLimitPct,
      })
      .from(i)
      .where(and(eq(i.market, "cn"), eq(i.assetClass, "equity")))
      .orderBy(asc(i.symbol))
  ).filter(relayUniverse);
  const symbols = new Map(universe.map((u) => [u.id, u.symbol]));
  const hash = createHash("sha256").update(JSON.stringify(universe));
  const days: T[] = [];

  let base = new Map<string, RelayBar>(),
    prior = new Map<string, RelayBar>();
  let duplicates = 0,
    missingSessions = 0;
  for (const [index, date] of dates.entries()) {
    await yieldTurn();
    signal?.throwIfAborted();
    const start = Date.parse(`${date}T00:00:00+08:00`);
    const rows = await db
      .select({
        id: c.instrumentId,
        open: c.open,
        close: c.close,
        volume: c.volume,
        arrival: c.ingestedAt,
        ts: c.ts,
      })
      .from(c)
      .where(
        and(
          eq(c.interval, "1d"),
          gte(c.ts, new Date(start)),
          lt(c.ts, new Date(start + 86400000)),
          lte(c.ingestedAt, new Date(now)),
        ),
      )
      .orderBy(asc(c.ts), asc(c.instrumentId));
    const current = new Map<string, RelayBar>();
    const conflicts = new Set<string>();
    hash.update(date);
    for (const row of rows) {
      const symbol = symbols.get(row.id);
      if (!symbol) continue;
      const { open, close, volume } = row,
        arrival = row.arrival.getTime();
      hash.update(JSON.stringify([symbol, row.ts.getTime(), open, close, volume, arrival]));
      if (current.has(symbol)) {
        conflicts.add(symbol);
        duplicates++;
      }
      current.set(symbol, { open, close, volume, arrival });
    }
    for (const symbol of conflicts) current.delete(symbol);
    if (!current.size) missingSessions++;
    if (index >= 2) days.push(reduce(date, universe, base, prior, current));
    base = prior;
    prior = current;
  }
  return {
    days,
    coverage: {
      universe: universe.length,
      duplicates,
      missingSessions,
    },
    dataHash: hash.digest("hex"),
  };
}
