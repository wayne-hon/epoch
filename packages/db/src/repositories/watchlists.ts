import { and, asc, eq, sql } from "drizzle-orm";
import { instruments } from "../schema/instruments";
import { watchlistItems, watchlists } from "../schema/watchlists";
import type { Db } from "../types";

export interface Watchlist {
  id: string;
  name: string;
  market: string;
  isFeatured: boolean;
  symbols: string[];
}

async function hydrate(
  db: Db,
  id: string,
  name: string,
  market: string,
  isFeatured: boolean,
): Promise<Watchlist> {
  const rows = await db
    .select({ symbol: instruments.symbol })
    .from(watchlistItems)
    .innerJoin(instruments, eq(watchlistItems.instrumentId, instruments.id))
    .where(eq(watchlistItems.watchlistId, id))
    .orderBy(asc(watchlistItems.position), asc(instruments.symbol));
  return { id, name, market, isFeatured, symbols: rows.map((row) => row.symbol) };
}

export async function getFeaturedWatchlist(db: Db, market?: string): Promise<Watchlist | null> {
  const [row] = await db
    .select()
    .from(watchlists)
    .where(
      market
        ? and(eq(watchlists.isFeatured, true), eq(watchlists.market, market))
        : eq(watchlists.isFeatured, true),
    )
    .limit(1);
  if (!row) return null;
  return hydrate(db, row.id, row.name, row.market, row.isFeatured);
}

export async function findWatchlistById(db: Db, id: string) {
  const [row] = await db.select().from(watchlists).where(eq(watchlists.id, id)).limit(1);
  return row ?? null;
}

export async function getWatchlistById(db: Db, id: string): Promise<Watchlist | null> {
  const row = await findWatchlistById(db, id);
  if (!row) return null;
  return hydrate(db, row.id, row.name, row.market, row.isFeatured);
}

export async function getUserWatchlists(db: Db, userId: string): Promise<Watchlist[]> {
  const rows = await db
    .select()
    .from(watchlists)
    .where(eq(watchlists.userId, userId))
    .orderBy(asc(watchlists.createdAt));
  return Promise.all(rows.map((row) => hydrate(db, row.id, row.name, row.market, row.isFeatured)));
}

export async function createWatchlist(
  db: Db,
  input: { userId: string; name: string; market?: string; symbols?: string[] },
): Promise<Watchlist> {
  const [row] = await db
    .insert(watchlists)
    .values({ userId: input.userId, name: input.name, market: input.market ?? "cn" })
    .returning();
  if (!row) throw new Error("Failed to create watchlist");

  if (input.symbols?.length) {
    await addSymbolsToWatchlist(db, row.id, input.symbols);
  }
  return hydrate(db, row.id, row.name, row.market, row.isFeatured);
}

export async function addSymbolsToWatchlist(
  db: Db,
  watchlistId: string,
  symbols: string[],
): Promise<void> {
  const rows = await db
    .select({ id: instruments.id, symbol: instruments.symbol })
    .from(instruments);
  const bySymbol = new Map(rows.map((row) => [row.symbol, row.id]));

  const [positionRow] = await db
    .select({ highest: sql<number>`coalesce(max(${watchlistItems.position}), -1)` })
    .from(watchlistItems)
    .where(eq(watchlistItems.watchlistId, watchlistId));
  const basePosition = Number(positionRow?.highest ?? -1) + 1;

  const values = symbols
    .map((symbol, index) => {
      const instrumentId = bySymbol.get(symbol);
      if (!instrumentId) return null;
      return { watchlistId, instrumentId, position: basePosition + index };
    })
    .filter(
      (value): value is { watchlistId: string; instrumentId: string; position: number } =>
        value != null,
    );

  if (values.length > 0) {
    await db.insert(watchlistItems).values(values).onConflictDoNothing();
  }
}

export async function removeSymbolFromWatchlist(
  db: Db,
  watchlistId: string,
  symbol: string,
): Promise<boolean> {
  const [instrument] = await db
    .select({ id: instruments.id })
    .from(instruments)
    .where(eq(instruments.symbol, symbol))
    .limit(1);
  if (!instrument) return false;

  const deleted = await db
    .delete(watchlistItems)
    .where(
      and(
        eq(watchlistItems.watchlistId, watchlistId),
        eq(watchlistItems.instrumentId, instrument.id),
      ),
    )
    .returning({ instrumentId: watchlistItems.instrumentId });
  return deleted.length > 0;
}
