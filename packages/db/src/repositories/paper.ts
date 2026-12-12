import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import { paperAccounts, paperNav } from "../schema/paper";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for the paper book that GATE 02 is evaluated on.
 *
 * Two responsibilities, both evidence-oriented:
 *
 * - `createPaperAccount` registers the strategy/capital baseline. `strategyId`
 *   is an application-level key (no foreign key), matching `strategy_state`: a
 *   paper book may exist before the strategy is registered.
 * - `upsertPaperNav` writes *one row per account per day*. Re-submitting a day
 *   (a corrected close, an amended position mark) replaces the snapshot instead
 *   of appending, so the series cannot double-count a day; `createdAt` is kept
 *   from the first write so the row still says when it first became evidence.
 *
 * Timestamps are returned as ISO strings (the repository contract), while the
 * columns store UTC epoch milliseconds. `date` is canonical `YYYY-MM-DD`, so
 * ordering it lexicographically is also ordering it chronologically.
 */

/* -------------------------------------------------------------------------- */
/* Contracts                                                                   */
/* -------------------------------------------------------------------------- */

export interface PaperAccount {
  id: string;
  strategyId: string;
  name: string;
  initialCapital: number;
  createdAt: string;
}

export interface CreatePaperAccountInput {
  /** Optional caller-minted id (imports/tests); defaults to a random UUID. */
  id?: string;
  strategyId: string;
  name: string;
  initialCapital: number;
}

export interface PaperNavPoint {
  accountId: string;
  /** Trading day, `YYYY-MM-DD`. */
  date: string;
  nav: number;
  cash: number;
  positionsValue: number;
  /** Cumulative P&L as a decimal of the account's initial capital. */
  pnlPct: number;
  createdAt: string;
}

export interface UpsertPaperNavInput {
  /** Trading day, `YYYY-MM-DD`. */
  date: string;
  nav: number;
  /** Cash sleeve at the close; defaults to 0. */
  cash?: number;
  /** Mark-to-market positions value; defaults to `nav - cash`. */
  positionsValue?: number;
  /** Cumulative return; defaults to `nav / initialCapital - 1`. */
  pnlPct?: number;
}

export interface ListPaperNavOptions {
  /** Inclusive lower bound (`YYYY-MM-DD`). */
  from?: string;
  /** Inclusive upper bound (`YYYY-MM-DD`). */
  to?: string;
  /** Maximum rows returned; ascending order, so this is the oldest N of the range. */
  limit?: number;
  /** Rows to skip after ordering; defaults to 0. */
  offset?: number;
}

export interface ListPaperAccountsOptions {
  strategyId?: string;
  limit?: number;
  offset?: number;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: string, field: string): void {
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Error(`${field} must be a calendar date (YYYY-MM-DD), received "${value}"`);
  }
}

function assertFinite(value: number, field: string): void {
  if (!Number.isFinite(value)) throw new Error(`${field} must be a finite number`);
}

function assertNonNegative(value: number, field: string): void {
  assertFinite(value, field);
  if (value < 0) throw new Error(`${field} must be non-negative`);
}

function toAccount(row: typeof paperAccounts.$inferSelect): PaperAccount {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

function toNavPoint(row: typeof paperNav.$inferSelect): PaperNavPoint {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

/** Builds the half-open-ish range predicates shared by the nav reads. */
function navRange(options: ListPaperNavOptions) {
  return [
    options.from ? gte(paperNav.date, options.from) : undefined,
    options.to ? lte(paperNav.date, options.to) : undefined,
  ].filter((condition) => condition !== undefined);
}

/* -------------------------------------------------------------------------- */
/* Accounts                                                                    */
/* -------------------------------------------------------------------------- */

export async function createPaperAccount(
  db: Db,
  input: CreatePaperAccountInput,
): Promise<PaperAccount> {
  if (input.strategyId.trim().length === 0) throw new Error("strategyId must not be empty");
  if (input.name.trim().length === 0) throw new Error("name must not be empty");
  assertFinite(input.initialCapital, "initialCapital");
  if (input.initialCapital <= 0) throw new Error("initialCapital must be positive");

  const [row] = await db
    .insert(paperAccounts)
    .values({
      ...(input.id === undefined ? {} : { id: input.id }),
      strategyId: input.strategyId.trim(),
      name: input.name.trim(),
      initialCapital: input.initialCapital,
    })
    .returning();
  if (!row) throw new Error("Failed to create paper account");
  return toAccount(row);
}

export async function getPaperAccount(db: Db, id: string): Promise<PaperAccount | null> {
  const [row] = await db.select().from(paperAccounts).where(eq(paperAccounts.id, id)).limit(1);
  return row ? toAccount(row) : null;
}

export async function listPaperAccounts(
  db: Db,
  options: ListPaperAccountsOptions = {},
): Promise<PaperAccount[]> {
  const rows = await db
    .select()
    .from(paperAccounts)
    .where(options.strategyId ? eq(paperAccounts.strategyId, options.strategyId) : undefined)
    .orderBy(desc(paperAccounts.createdAt))
    .limit(options.limit ?? 50)
    .offset(options.offset ?? 0);
  return rows.map(toAccount);
}

/* -------------------------------------------------------------------------- */
/* Net asset value                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Writes the daily observation for an account, replacing a previous write of the
 * same `(accountId, date)`.
 *
 * The join against `paper_accounts` happens before the write (inside the same
 * transaction) so a missing account is reported as `null` — a 404 for the HTTP
 * layer — instead of surfacing as a bare foreign-key constraint error. The
 * `(account_id, date)` primary key is the conflict target; the update leaves
 * `created_at` untouched, so it keeps recording when the day first arrived.
 */
export async function upsertPaperNav(
  db: Db,
  accountId: string,
  input: UpsertPaperNavInput,
): Promise<PaperNavPoint | null> {
  assertDate(input.date, "date");
  assertNonNegative(input.nav, "nav");
  const cash = input.cash ?? 0;
  assertNonNegative(cash, "cash");
  const positionsValue = input.positionsValue ?? Math.max(0, input.nav - cash);
  assertNonNegative(positionsValue, "positionsValue");
  assertFinite(input.pnlPct ?? 0, "pnlPct");

  return db.transaction(
    async (tx) => {
      const [account] = await tx
        .select({ id: paperAccounts.id, initialCapital: paperAccounts.initialCapital })
        .from(paperAccounts)
        .where(eq(paperAccounts.id, accountId))
        .limit(1);
      if (!account) return null;

      // `pnlPct` is derivable from the account's baseline, so callers that only
      // know the close's NAV can leave it out; an explicit value still wins.
      const pnlPct =
        input.pnlPct ?? (account.initialCapital > 0 ? input.nav / account.initialCapital - 1 : 0);

      const [row] = await tx
        .insert(paperNav)
        .values({ accountId, date: input.date, nav: input.nav, cash, positionsValue, pnlPct })
        .onConflictDoUpdate({
          target: [paperNav.accountId, paperNav.date],
          set: { nav: input.nav, cash, positionsValue, pnlPct },
        })
        .returning();
      if (!row) throw new Error("Failed to upsert paper nav");
      return toNavPoint(row);
    },
    { behavior: "immediate" },
  );
}

/**
 * The account's NAV series, oldest first.
 *
 * Ascending order is part of the contract: drawdown and win-rate math walk the
 * series forward, and callers should not need to re-sort evidence.
 */
export async function listPaperNav(
  db: Db,
  accountId: string,
  options: ListPaperNavOptions = {},
): Promise<PaperNavPoint[]> {
  const range = navRange(options);
  const rows = await db
    .select()
    .from(paperNav)
    .where(and(eq(paperNav.accountId, accountId), ...range))
    .orderBy(asc(paperNav.date))
    .limit(options.limit ?? 10_000)
    .offset(options.offset ?? 0);
  return rows.map(toNavPoint);
}

/**
 * The most recent `limit` observations, still returned oldest first.
 *
 * The query has to walk the index backwards to find the tail, then the result is
 * reversed so callers always receive a chronological series ("the last 60 days"
 * is the natural input for the gate evaluator).
 */
export async function listRecentPaperNav(
  db: Db,
  accountId: string,
  limit = 60,
): Promise<PaperNavPoint[]> {
  const rows = await db
    .select()
    .from(paperNav)
    .where(eq(paperNav.accountId, accountId))
    .orderBy(desc(paperNav.date))
    .limit(Math.max(1, limit));
  return rows.reverse().map(toNavPoint);
}
