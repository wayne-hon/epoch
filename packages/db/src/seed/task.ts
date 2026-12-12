import { createSyntheticProvider, marketRegistry } from "@epoch/core";
import { eq, sql } from "drizzle-orm";
import { countCandles, insertCandles } from "../repositories/candles";
import {
  countInstruments,
  countInstrumentsByMarket,
  upsertInstrument,
} from "../repositories/instruments";
import { addSymbolsToWatchlist, getFeaturedWatchlist } from "../repositories/watchlists";
import { instruments, watchlists } from "../schema";
import type { Db } from "../types";

export interface SeedResult {
  instruments: number;
  candles: number;
  createdWatchlist: boolean;
}

export interface SeedOptions {
  asOf?: Date;
  log?: (message: string) => void;
}

const FEATURED_WATCHLISTS = marketRegistry.list();

/**
 * Loads the deterministic demo universe through the market-data provider.
 *
 * The provider abstraction is the same one a real vendor adapter implements, so
 * this is a genuine ingestion path — just with synthetic candles.
 */
export async function seedDatabase(db: Db, options: SeedOptions = {}): Promise<SeedResult> {
  const log = options.log ?? (() => {});
  const provider = createSyntheticProvider({ asOf: options.asOf });
  const descriptors = await provider.listInstruments();

  let candleCount = 0;
  const instrumentIds = new Map<string, string>();

  for (const descriptor of descriptors) {
    const row = await upsertInstrument(db, {
      symbol: descriptor.symbol,
      name: descriptor.name,
      market: descriptor.market,
      exchange: descriptor.exchange,
      board: descriptor.board,
      currency: descriptor.currency,
      assetClass: descriptor.assetClass,
      sector: descriptor.sector,
      country: descriptor.country,
      sharesOutstanding: descriptor.sharesOutstanding,
      lotSize: descriptor.lotSize,
      priceLimitPct: descriptor.priceLimitPct,
      description: descriptor.description,
    });
    instrumentIds.set(descriptor.symbol, row.id);

    const daily = await provider.getCandles({ symbol: descriptor.symbol, interval: "1d" });
    const hourly = await provider.getCandles({ symbol: descriptor.symbol, interval: "1h" });

    const rows = [
      ...daily.map((candle) => ({
        instrumentId: row.id,
        interval: "1d" as const,
        ts: new Date(candle.time),
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
      })),
      ...hourly.map((candle) => ({
        instrumentId: row.id,
        interval: "1h" as const,
        ts: new Date(candle.time),
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
      })),
    ];

    await insertCandles(db, rows);
    candleCount += rows.length;
    log(`  ${descriptor.symbol.padEnd(10)} ${rows.length.toString().padStart(6)} bars`);
  }

  let createdWatchlist = false;
  for (const module of FEATURED_WATCHLISTS) {
    const featured = await getFeaturedWatchlist(db, module.definition.id);
    if (featured) continue;
    const [created] = await db
      .insert(watchlists)
      .values({
        name: `${module.definition.shortName} Featured`,
        market: module.definition.id,
        isFeatured: true,
      })
      .returning();
    if (created) {
      await addSymbolsToWatchlist(db, created.id, module.definition.featuredSymbols);
      createdWatchlist = true;
    }
  }

  // Remove the old demo ticker that predates exchange suffixes.
  await db.delete(instruments).where(eq(instruments.symbol, "600519.SS"));

  // Refresh planner statistics once, after the bulk load. Without this the first
  // real query plans against an empty table and can pick poor join orders.
  // SQLite: `ANALYZE` is still valid and is exactly what the query planner needs.
  await db.run(sql`ANALYZE`);

  return { instruments: descriptors.length, candles: candleCount, createdWatchlist };
}

export async function seedIfEmpty(db: Db, options: SeedOptions = {}): Promise<boolean> {
  const counts = await countInstrumentsByMarket(db);
  // Modules can be added to the registry over time; top up an existing demo
  // database until every registered market is present.
  const needsSeed = marketRegistry.list().some((module) => {
    const count = counts[module.definition.id] ?? 0;
    return count < module.instruments.length;
  });
  if (!needsSeed) return false;
  const result = await seedDatabase(db, options);
  return result.instruments > 0;
}

export async function countAll(db: Db): Promise<{ instruments: number; candles: number }> {
  return {
    instruments: await countInstruments(db),
    candles: await countCandles(db),
  };
}
