import { type Db, schema } from "@epoch/db";
import { rankActivity, relayUniverse } from "@epoch/quant";
import { and, eq, gt, gte, inArray, lt, lte } from "drizzle-orm";
import { shanghaiDay } from "./short-term";

// Selection ends at the previous session. Never replace a name because today's tape is missing.
export async function selectSample(
  db: Db,
  days: string[],
  now: number,
  perGroup: number,
  symbols?: string[],
) {
  const [base, prior, date] = days;
  const selectionCutoff = Math.min(now, Date.parse(`${date}T09:30:00+08:00`) - 1);
  const { candles: c, instruments: i } = schema;
  const bars = await db
    .select({ symbol: i.symbol, name: i.name, ts: c.ts, close: c.close, volume: c.volume })
    .from(i)
    .leftJoin(
      c,
      and(
        eq(i.id, c.instrumentId),
        eq(c.interval, "1d"),
        gte(c.ts, new Date(`${base}T00:00:00+08:00`)),
        lt(c.ts, new Date(`${date}T00:00:00+08:00`)),
        lte(c.ingestedAt, new Date(selectionCutoff)),
        gt(c.close, 0),
        gt(c.volume, 0),
      ),
    )
    .where(
      and(
        eq(i.market, "cn"),
        eq(i.assetClass, "equity"),
        symbols ? inArray(i.symbol, symbols) : undefined,
      ),
    );
  const names = new Map(bars.map((b) => [b.symbol, b.name]));
  const entries = bars.flatMap(({ ts, close, volume, ...b }) =>
    ts && close && volume
      ? [[b.symbol + shanghaiDay(ts.getTime()), { ...b, ts, close, volume }] as const]
      : [],
  );
  const byDay = new Map(entries);
  const seen = new Set<string>();
  for (const [key] of entries) {
    if (seen.has(key)) byDay.delete(key);
    seen.add(key);
  }
  const describe = (symbol: string) => {
    const a = byDay.get(symbol + base),
      b = byDay.get(symbol + prior);
    return {
      symbol,
      name: names.get(symbol) ?? null,
      priorClose: b?.close ?? null,
      priorReturn: a && b ? b.close / a.close - 1 : null,
    };
  };
  if (symbols)
    return {
      selection: "explicit",
      stocks: symbols.map((symbol) => ({ ...describe(symbol), group: "basket" })),
    };
  const session = (date: string) =>
    new Map(
      [...names.keys()].flatMap((symbol) => {
        const bar = byDay.get(symbol + date);
        return bar ? [[symbol, bar] as const] : [];
      }),
    );
  const universe = Array.from(names, ([symbol, name]) => ({ symbol, name })).filter(relayUniverse);
  const a = session(base!),
    b = session(prior!);
  const paired = universe.filter((s) => a.has(s.symbol) && b.has(s.symbol)).length;
  return { ...rankActivity(universe, a, b, perGroup), paired, universe: universe.length };
}
