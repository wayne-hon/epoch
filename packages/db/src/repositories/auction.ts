import { brokerOpening } from "@epoch/datasource";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { type AuctionPrintRow, auctionPrints, type NewAuctionPrintRow } from "../schema/auction";
import { instruments } from "../schema/instruments";
import type { Db } from "../types";

/**
 * 竞价留痕读写。
 *
 * 写入是**幂等 upsert**：同一 (instrument, date, session) 重复采集只补充同价缺失曲线，保留最早观察，
 * 因此每日任务可以安全重跑、补采也不会产生重复。读取按日期升序，供个股分时图
 * 与历史查询使用。
 */

export async function upsertAuctionPrints(
  db: Db,
  prints: readonly NewAuctionPrintRow[],
): Promise<number> {
  if (prints.length === 0) return 0;
  let written = 0;
  for (const print of prints) {
    await db
      .insert(auctionPrints)
      .values(print)
      .onConflictDoUpdate({
        target: [auctionPrints.instrumentId, auctionPrints.date, auctionPrints.session],
        set: {
          // A subsequent tape can enrich the indicative curve but must not
          // replace the first print, exact share count or its observation clock.
          curve: sql`coalesce(${auctionPrints.curve},excluded.curve)`,
        },
        setWhere: sql`${auctionPrints.curve} IS NULL AND excluded.curve IS NOT NULL AND ${auctionPrints.price}=excluded.price`,
      });
    written += 1;
  }
  return written;
}

export async function readAuctionPrints(
  db: Db,
  instrumentId: string,
  options: { from?: string; to?: string } = {},
): Promise<AuctionPrintRow[]> {
  const conditions = [eq(auctionPrints.instrumentId, instrumentId)];
  if (options.from !== undefined) conditions.push(gte(auctionPrints.date, options.from));
  if (options.to !== undefined) conditions.push(lte(auctionPrints.date, options.to));
  return db
    .select()
    .from(auctionPrints)
    .where(and(...conditions))
    .orderBy(asc(auctionPrints.date), asc(auctionPrints.session));
}

/**
 * Latest captured auction day **on or before** `date` for one instrument.
 *
 * The auction panel follows the trading session, not the calendar day: before a
 * new session's auction is captured (e.g. 00:30 or 09:00 next morning) the
 * previous session's prints are the correct ones to show.
 */
export async function latestAuctionDateAtOrBefore(
  db: Db,
  instrumentId: string,
  date: string,
): Promise<string | null> {
  const rows = await db.all<unknown[]>(
    sql`SELECT MAX(date) FROM ${auctionPrints} WHERE instrument_id = ${instrumentId} AND date <= ${date}`,
  );
  const value = rows[0]?.[0];
  return typeof value === "string" ? value : null;
}

/** Latest trading day with any captured auction print (freshness probe). */
export async function latestAuctionDate(db: Db): Promise<string | null> {
  const rows = await db.all<unknown[]>(sql`SELECT MAX(date) FROM ${auctionPrints}`);
  const value = rows[0]?.[0];
  return typeof value === "string" ? value : null;
}

/** Count captured rows, optionally for one day (job summaries). */
export async function countAuctionPrints(db: Db, date?: string): Promise<number> {
  const rows =
    date === undefined
      ? await db.all<unknown[]>(sql`SELECT COUNT(*) FROM ${auctionPrints}`)
      : await db.all<unknown[]>(sql`SELECT COUNT(*) FROM ${auctionPrints} WHERE date = ${date}`);
  return Number(rows[0]?.[0] ?? 0);
}

/** Archive only authenticated instrument identities. Never replace a prior observation. */
export async function storeBrokerOpening(
  db: Db,
  rows: unknown[],
  date: string,
  receivedAt: number,
) {
  const { quotes } = brokerOpening(rows, date, receivedAt);
  const stocks = await db
    .select({ id: instruments.id, symbol: instruments.symbol })
    .from(instruments)
    .where(and(eq(instruments.market, "cn"), eq(instruments.assetClass, "equity")));
  const ids = new Map(stocks.map((s) => [s.symbol, s.id]));
  const records = quotes.flatMap((q) => {
    const instrumentId = ids.get(q.symbol);
    return instrumentId
      ? [
          {
            instrumentId,
            date,
            session: "open" as const,
            price: q.price,
            amountCny: q.amount,
            previousClose: q.prevClose,
            volume: q.volume,
            time: q.time.slice(11, 19),
            source: "biying.broker",
            capturedAt: new Date(receivedAt),
          },
        ]
      : [];
  });
  let written = 0;
  await db.transaction(async (tx) => {
    for (let i = 0; i < records.length; i += 300) {
      const result = await tx
        .insert(auctionPrints)
        .values(records.slice(i, i + 300))
        .onConflictDoNothing()
        .returning({ id: auctionPrints.instrumentId });
      written += result.length;
    }
  });
  return { observed: records.length, universe: stocks.length, written };
}
