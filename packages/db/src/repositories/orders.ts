import { and, asc, eq, gte, lte } from "drizzle-orm";
import { type PaperFillSide, paperFills } from "../schema/orders";
import { paperAccounts } from "../schema/paper";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for paper-trading fills.
 *
 * A fill is append-only evidence: unlike NAV (one row per day, corrected by
 * upsert) each execution is a distinct event, and rewriting history would make
 * the turnover/fill statistics untrustworthy. `notional` is stored next to
 * `qty × price` so the recorded cost survives a price restatement, and `fee` is
 * persisted for the same reason.
 */

export interface PaperFill {
  id: string;
  accountId: string;
  /** Trading day the fill belongs to, `YYYY-MM-DD`. */
  date: string;
  symbol: string;
  side: PaperFillSide;
  qty: number;
  price: number;
  notional: number;
  fee: number;
  createdAt: string;
}

export interface AppendPaperFillInput {
  date: string;
  symbol: string;
  side: PaperFillSide;
  qty: number;
  price: number;
  /**
   * Executed notional. Defaults to `qty × price`; pass it explicitly only when
   * the execution module knows a different effective notional (e.g. a partial
   * fill at several prices).
   */
  notional?: number;
  /** Commission + slippage; defaults to 0. */
  fee?: number;
}

export interface ListPaperFillsOptions {
  /** Exact trading day (`YYYY-MM-DD`). */
  date?: string;
  /** Inclusive lower bound (`YYYY-MM-DD`). */
  from?: string;
  /** Inclusive upper bound (`YYYY-MM-DD`). */
  to?: string;
  limit?: number;
  offset?: number;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: string, field: string): void {
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Error(`${field} must be a calendar date (YYYY-MM-DD), received "${value}"`);
  }
}

function assertPositive(value: number, field: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive finite number`);
  }
}

function toFill(row: typeof paperFills.$inferSelect): PaperFill {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

/**
 * Appends one fill.
 *
 * Returns `null` when the account does not exist, so the HTTP layer can answer
 * 404 instead of leaking a foreign-key error. The account join and the insert
 * share `BEGIN IMMEDIATE`, which keeps the check-then-insert pair atomic.
 */
export async function appendPaperFill(
  db: Db,
  accountId: string,
  input: AppendPaperFillInput,
): Promise<PaperFill | null> {
  assertDate(input.date, "date");
  if (input.symbol.trim().length === 0) throw new Error("symbol must not be empty");
  assertPositive(input.qty, "qty");
  assertPositive(input.price, "price");
  const notional = input.notional ?? input.qty * input.price;
  assertPositive(notional, "notional");
  const fee = input.fee ?? 0;
  if (!Number.isFinite(fee) || fee < 0) throw new Error("fee must be a non-negative finite number");

  return db.transaction(
    async (tx) => {
      const [account] = await tx
        .select({ id: paperAccounts.id })
        .from(paperAccounts)
        .where(eq(paperAccounts.id, accountId))
        .limit(1);
      if (!account) return null;

      const [row] = await tx
        .insert(paperFills)
        .values({
          accountId,
          date: input.date,
          symbol: input.symbol.trim(),
          side: input.side,
          qty: input.qty,
          price: input.price,
          notional,
          fee,
        })
        .returning();
      if (!row) throw new Error("Failed to append paper fill");
      return toFill(row);
    },
    { behavior: "immediate" },
  );
}

/**
 * Fills for one account, oldest first.
 *
 * Ordering is `(date, createdAt, id)`: `date` groups a day and the timestamp
 * keeps the executions of that day in the order they were recorded. Ties are
 * broken by id so a page is deterministic even if two fills share a millisecond.
 */
export async function listPaperFills(
  db: Db,
  accountId: string,
  options: ListPaperFillsOptions = {},
): Promise<PaperFill[]> {
  const range = [
    options.date ? eq(paperFills.date, options.date) : undefined,
    options.from ? gte(paperFills.date, options.from) : undefined,
    options.to ? lte(paperFills.date, options.to) : undefined,
  ].filter((condition) => condition !== undefined);
  const rows = await db
    .select()
    .from(paperFills)
    .where(and(eq(paperFills.accountId, accountId), ...range))
    .orderBy(asc(paperFills.date), asc(paperFills.createdAt), asc(paperFills.id))
    .limit(options.limit ?? 10_000)
    .offset(options.offset ?? 0);
  return rows.map(toFill);
}
