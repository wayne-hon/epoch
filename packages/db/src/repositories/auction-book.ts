import { and, asc, eq } from "drizzle-orm";
import { auctionBookSnapshots } from "../schema";
import type { Db } from "../types";

export interface AuctionBookSnapshotInput {
  instrumentId: string;
  date: string;
  kind: "open" | "close";
  /** Sample time, epoch ms. */
  at: number;
  bid1Price?: number | null;
  bid1Volume?: number | null;
  ask1Price?: number | null;
  ask1Volume?: number | null;
  source?: string;
}

/**
 * Idempotent sample insert/update, keyed by `(instrument, date, kind, at)`.
 * A re-sampled second upserts instead of duplicating.
 */
export async function upsertAuctionBookSnapshots(
  db: Db,
  rows: readonly AuctionBookSnapshotInput[],
): Promise<number> {
  if (rows.length === 0) return 0;
  for (const row of rows) {
    await db
      .insert(auctionBookSnapshots)
      .values({
        instrumentId: row.instrumentId,
        date: row.date,
        kind: row.kind,
        at: row.at,
        bid1Price: row.bid1Price ?? null,
        bid1Volume: row.bid1Volume ?? null,
        ask1Price: row.ask1Price ?? null,
        ask1Volume: row.ask1Volume ?? null,
        source: row.source ?? "biying",
      })
      .onConflictDoUpdate({
        target: [
          auctionBookSnapshots.instrumentId,
          auctionBookSnapshots.date,
          auctionBookSnapshots.kind,
          auctionBookSnapshots.at,
        ],
        set: {
          bid1Price: row.bid1Price ?? null,
          bid1Volume: row.bid1Volume ?? null,
          ask1Price: row.ask1Price ?? null,
          ask1Volume: row.ask1Volume ?? null,
        },
      });
  }
  return rows.length;
}

export async function readAuctionBookSnapshots(
  db: Db,
  instrumentId: string,
  date: string,
  kind: "open" | "close",
) {
  return db
    .select()
    .from(auctionBookSnapshots)
    .where(
      and(
        eq(auctionBookSnapshots.instrumentId, instrumentId),
        eq(auctionBookSnapshots.date, date),
        eq(auctionBookSnapshots.kind, kind),
      ),
    )
    .orderBy(asc(auctionBookSnapshots.at));
}
