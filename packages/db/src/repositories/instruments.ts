import type { Instrument } from "@epoch/core";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { type InstrumentRow, instruments, type NewInstrumentRow } from "../schema/instruments";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

export function toInstrument(row: InstrumentRow): Instrument {
  return {
    id: row.id,
    symbol: row.symbol,
    name: row.name,
    market: row.market,
    exchange: row.exchange,
    board: row.board,
    currency: row.currency,
    assetClass: row.assetClass,
    sector: row.sector,
    country: row.country,
    sharesOutstanding: row.sharesOutstanding,
    lotSize: row.lotSize,
    priceLimitPct: row.priceLimitPct,
    createdAt: toIsoString(row.createdAt),
  };
}

/**
 * All tradable instruments.
 *
 * Funds (30k+) and futures are ingested for the data-coverage matrix and are
 * not part of the screener universe by default: a 36k-row scan silently turns
 * every list page into a multi-second request. Callers that do want them pass
 * `assetClasses`.
 */
export async function listInstruments(
  db: Db,
  options: { assetClasses?: readonly InstrumentRow["assetClass"][] } = {},
): Promise<Instrument[]> {
  const query = db.select().from(instruments);
  const rows =
    options.assetClasses === undefined
      ? await query
          .where(inArray(instruments.assetClass, ["equity", "etf", "index", "crypto", "fx"]))
          .orderBy(asc(instruments.symbol))
      : await query
          .where(inArray(instruments.assetClass, [...options.assetClasses]))
          .orderBy(asc(instruments.symbol));
  return rows.map(toInstrument);
}

export async function findInstrumentBySymbol(
  db: Db,
  symbol: string,
): Promise<InstrumentRow | null> {
  const [row] = await db.select().from(instruments).where(eq(instruments.symbol, symbol)).limit(1);
  return row ?? null;
}

export async function countInstruments(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(instruments);
  return Number(row?.count ?? 0);
}

/** Per-market coverage, used to top up newly registered market modules. */
export async function countInstrumentsByMarket(db: Db): Promise<Record<string, number>> {
  const rows = await db
    .select({ market: instruments.market, count: sql<number>`count(*)` })
    .from(instruments)
    .groupBy(instruments.market);
  return Object.fromEntries(rows.map((row) => [row.market, Number(row.count)]));
}

export async function upsertInstrument(db: Db, input: NewInstrumentRow): Promise<InstrumentRow> {
  const [row] = await db
    .insert(instruments)
    .values(input)
    .onConflictDoUpdate({
      target: instruments.symbol,
      set: {
        name: input.name,
        market: input.market,
        exchange: input.exchange,
        board: input.board ?? null,
        currency: input.currency,
        assetClass: input.assetClass,
        sector: input.sector ?? null,
        country: input.country ?? null,
        sharesOutstanding: input.sharesOutstanding ?? null,
        lotSize: input.lotSize ?? 1,
        priceLimitPct: input.priceLimitPct ?? null,
        description: input.description ?? null,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error(`Failed to upsert instrument ${input.symbol}`);
  return row;
}

/** Instrument counts per (market, asset_class) — the data-coverage matrix. */
export async function countInstrumentsByMarketAsset(
  db: Db,
): Promise<Array<{ market: string; assetClass: string; count: number }>> {
  const rows = await db.all<unknown[]>(
    sql`SELECT market, asset_class, COUNT(*) FROM instruments GROUP BY market, asset_class`,
  );
  return rows.map((row) => ({
    market: String((row as unknown[])[0] ?? ""),
    assetClass: String((row as unknown[])[1] ?? ""),
    count: Number((row as unknown[])[2] ?? 0),
  }));
}

/** One catalog row (no quote): used to browse fund/futures instruments. */
export interface InstrumentCatalogOptions {
  market?: string;
  assetClass?: string;
  q?: string;
  limit: number;
  offset?: number;
}

export async function listInstrumentCatalog(
  db: Db,
  options: InstrumentCatalogOptions,
): Promise<{ total: number; rows: Instrument[] }> {
  const filters = [];
  if (options.market !== undefined && options.market.length > 0 && options.market !== "all") {
    filters.push(eq(instruments.market, options.market));
  }
  if (options.assetClass !== undefined && options.assetClass.length > 0) {
    filters.push(eq(instruments.assetClass, options.assetClass as never));
  }
  const needle = options.q?.trim();
  if (needle !== undefined && needle.length > 0) {
    const pattern = `%${needle.toLowerCase()}%`;
    filters.push(
      sql`(lower(${instruments.symbol}) LIKE ${pattern} OR lower(${instruments.name}) LIKE ${pattern})`,
    );
  }
  const where = filters.length === 0 ? undefined : sql.join(filters, sql` AND `);
  const countRows = await db.all<unknown[]>(
    sql`SELECT COUNT(*) FROM instruments${where === undefined ? sql`` : sql` WHERE ${where}`}`,
  );
  const total = Number(countRows[0]?.[0] ?? 0);
  const rows =
    where === undefined
      ? await db
          .select()
          .from(instruments)
          .orderBy(asc(instruments.symbol))
          .limit(options.limit)
          .offset(options.offset ?? 0)
      : await db
          .select()
          .from(instruments)
          .where(where)
          .orderBy(asc(instruments.symbol))
          .limit(options.limit)
          .offset(options.offset ?? 0);
  return { total, rows: rows.map(toInstrument) };
}
