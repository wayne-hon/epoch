import { and, desc, eq } from "drizzle-orm";
import { type PortfolioPosition, portfolioSnapshots } from "../schema/portfolio";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for portfolio snapshots — the book handed to the `portfolioManager`
 * role.
 *
 * The snapshot is evidence, not a calculation: NAV, cash and positions are the
 * numbers a writer observed at one close. `(asOf, name)` is the natural key, so
 * `upsertPortfolioSnapshot` replaces a corrected day in place instead of
 * appending a second version of it; `createdAt` is kept from the first write so
 * the row still says when that day first became evidence.
 *
 * `getLatestPortfolioSnapshot` is the read the team wiring uses: the most recent
 * `asOf` (then the most recent write of that day), optionally restricted to one
 * named book. Returning `null` is meaningful — it tells the orchestrator there
 * is no portfolio data and the role must not invent a weight.
 *
 * A snapshot may be *derived* (see `apps/api/src/services/portfolio-derive.ts`),
 * in which case a holding with no mark price carries `shares` but no `weight`:
 * unknown is omitted rather than recorded as 0. Writers therefore pass
 * {@link PortfolioPositionWrite}, while readers see {@link PortfolioPosition}.
 */

/* -------------------------------------------------------------------------- */
/* Contracts                                                                   */
/* -------------------------------------------------------------------------- */

/** Default book name used when a writer does not name its portfolio. */
export const DEFAULT_PORTFOLIO_NAME = "main";

export type { PortfolioPosition };

export interface PortfolioSnapshot {
  id: string;
  /** Trading day the snapshot describes, `YYYY-MM-DD` (UTC). */
  asOf: string;
  /** Book name; `(asOf, name)` is the natural key. */
  name: string;
  /** Total net asset value (cash + positions value), in account currency. */
  nav: number;
  /** Cash sleeve at the close. */
  cash: number;
  /** Positions recorded for this snapshot. */
  positions: PortfolioPosition[];
  /** Provenance note, or null. */
  note: string | null;
  /** ISO-8601 creation instant (kept from the first write of the day). */
  createdAt: string;
}

/**
 * A position as a *writer* may supply it.
 *
 * A hand-written snapshot always carries a `weight`, but a snapshot derived from
 * executed fills can hold a name whose mark price is missing. The honest value
 * of that weight is "unknown", never 0, so it is omitted: readers must treat a
 * stored position without `weight` as *not computable* instead of as a zero
 * allocation. At least one of `weight`, `shares` or `marketValue` is required so
 * a position cannot be an empty symbol with no content.
 */
export interface PortfolioPositionWrite {
  symbol: string;
  /** Target share of NAV, 0..1; omitted when the writer cannot compute it. */
  weight?: number;
  shares?: number;
  marketValue?: number;
}

export interface UpsertPortfolioSnapshotInput {
  /** Trading day, `YYYY-MM-DD`. */
  asOf: string;
  /** Book name; defaults to {@link DEFAULT_PORTFOLIO_NAME}. */
  name?: string;
  nav: number;
  /** Cash sleeve; defaults to 0. */
  cash?: number;
  positions: readonly PortfolioPositionWrite[];
  note?: string | null;
}

export interface UpsertPortfolioSnapshotResult {
  snapshot: PortfolioSnapshot;
  /** True when the snapshot was inserted, false when an existing day was replaced. */
  created: boolean;
}

export interface GetLatestPortfolioSnapshotOptions {
  /** Restrict the read to one named book; omitted means every book. */
  name?: string;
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
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number`);
  }
}

function assertNonNegative(value: number, field: string): void {
  assertFinite(value, field);
  if (value < 0) throw new Error(`${field} must be non-negative`);
}

function normalizeName(value: string | undefined): string {
  const name = (value ?? DEFAULT_PORTFOLIO_NAME).trim();
  if (name.length === 0) throw new Error("name must not be empty");
  if (name.length > 200) throw new Error("name must be at most 200 characters");
  return name;
}

/**
 * Canonical position list: symbols are trimmed and upper-cased, numeric fields
 * are validated, optional fields are only written when supplied and a duplicate
 * symbol is rejected (two weights for one name would make the book ambiguous).
 *
 * `weight` is optional on the way in (see {@link PortfolioPositionWrite}); when
 * it is absent the key is left out of the stored JSON. This is the one place the
 * stored shape can differ from {@link PortfolioPosition}, whose `weight` is
 * required for hand-written snapshots — a derived book may legitimately have a
 * holding it cannot price.
 */
function normalizePositions(positions: readonly PortfolioPositionWrite[]): PortfolioPosition[] {
  if (!Array.isArray(positions)) throw new Error("positions must be an array");
  const seen = new Set<string>();
  return positions.map((position) => {
    const symbol = typeof position.symbol === "string" ? position.symbol.trim().toUpperCase() : "";
    if (symbol.length === 0) throw new Error("each position needs a non-empty symbol");
    if (symbol.length > 32) throw new Error(`position symbol "${symbol}" is too long`);
    if (seen.has(symbol)) throw new Error(`duplicate position symbol "${symbol}"`);
    seen.add(symbol);

    const normalized: PortfolioPositionWrite = { symbol };
    if (position.weight !== undefined) {
      assertFinite(position.weight, `weight for ${symbol}`);
      if (position.weight < 0 || position.weight > 1) {
        throw new Error(`weight for ${symbol} must be between 0 and 1`);
      }
      normalized.weight = position.weight;
    }
    if (position.shares !== undefined) {
      assertFinite(position.shares, `shares for ${symbol}`);
      if (position.shares <= 0) throw new Error(`shares for ${symbol} must be positive`);
      normalized.shares = position.shares;
    }
    if (position.marketValue !== undefined) {
      assertNonNegative(position.marketValue, `marketValue for ${symbol}`);
      normalized.marketValue = position.marketValue;
    }
    if (
      normalized.weight === undefined &&
      normalized.shares === undefined &&
      normalized.marketValue === undefined
    ) {
      throw new Error(
        `position ${symbol} must carry at least one of weight, shares or marketValue`,
      );
    }
    return normalized as PortfolioPosition;
  });
}

function toSnapshot(row: typeof portfolioSnapshots.$inferSelect): PortfolioSnapshot {
  return {
    id: row.id,
    asOf: row.asOf,
    name: row.name,
    nav: row.nav,
    cash: row.cash,
    positions: row.positions,
    note: row.note,
    createdAt: toIsoString(row.createdAt),
  };
}

/* -------------------------------------------------------------------------- */
/* Writes                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Writes one book's snapshot for a trading day, replacing a previous write of
 * the same `(asOf, name)`.
 *
 * The read-then-write runs inside `BEGIN IMMEDIATE` so two concurrent writers of
 * the same day cannot both insert; the unique index is the backstop for a writer
 * that bypasses the transaction. The update leaves `created_at` untouched, so it
 * still records when the day first arrived.
 */
export async function upsertPortfolioSnapshot(
  db: Db,
  input: UpsertPortfolioSnapshotInput,
): Promise<UpsertPortfolioSnapshotResult> {
  assertDate(input.asOf, "asOf");
  const name = normalizeName(input.name);
  assertNonNegative(input.nav, "nav");
  const cash = input.cash ?? 0;
  assertNonNegative(cash, "cash");
  const positions = normalizePositions(input.positions);
  const note = input.note?.trim() ? input.note.trim() : null;

  return db.transaction(
    async (tx) => {
      const scoped = tx as unknown as Db;
      const [existing] = await scoped
        .select({ id: portfolioSnapshots.id })
        .from(portfolioSnapshots)
        .where(and(eq(portfolioSnapshots.asOf, input.asOf), eq(portfolioSnapshots.name, name)))
        .limit(1);

      if (existing) {
        const [row] = await scoped
          .update(portfolioSnapshots)
          .set({ nav: input.nav, cash, positions, note })
          .where(eq(portfolioSnapshots.id, existing.id))
          .returning();
        if (!row) throw new Error("Failed to update the portfolio snapshot");
        return { snapshot: toSnapshot(row), created: false };
      }

      const [row] = await scoped
        .insert(portfolioSnapshots)
        .values({
          asOf: input.asOf,
          name,
          nav: input.nav,
          cash,
          positions,
          note,
        })
        // Another writer may have won the race between the SELECT and INSERT;
        // the unique index turns that into a no-op instead of a 500.
        .onConflictDoNothing()
        .returning();
      if (row) return { snapshot: toSnapshot(row), created: true };

      const [raced] = await scoped
        .select()
        .from(portfolioSnapshots)
        .where(and(eq(portfolioSnapshots.asOf, input.asOf), eq(portfolioSnapshots.name, name)))
        .limit(1);
      if (!raced) throw new Error("Failed to upsert the portfolio snapshot");
      return { snapshot: toSnapshot(raced), created: false };
    },
    { behavior: "immediate" },
  );
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The most recent snapshot: highest `asOf`, then the latest write of that day.
 *
 * Pass `name` to pin one book. Passing no name asks the question the team wiring
 * needs — "what is the newest portfolio evidence in this store?" — so several
 * books can coexist and the freshest close wins.
 */
export async function getLatestPortfolioSnapshot(
  db: Db,
  options: GetLatestPortfolioSnapshotOptions = {},
): Promise<PortfolioSnapshot | null> {
  const name = options.name?.trim();
  const [row] = await db
    .select()
    .from(portfolioSnapshots)
    .where(name ? eq(portfolioSnapshots.name, name) : undefined)
    .orderBy(desc(portfolioSnapshots.asOf), desc(portfolioSnapshots.createdAt))
    .limit(1);
  return row ? toSnapshot(row) : null;
}

/** One snapshot by id; null when unknown. Used to resolve an explicit snapshot id. */
export async function getPortfolioSnapshot(db: Db, id: string): Promise<PortfolioSnapshot | null> {
  const [row] = await db
    .select()
    .from(portfolioSnapshots)
    .where(eq(portfolioSnapshots.id, id))
    .limit(1);
  return row ? toSnapshot(row) : null;
}

/** Lists snapshots newest first (by `asOf`, then write time). */
export async function listPortfolioSnapshots(db: Db, limit = 20): Promise<PortfolioSnapshot[]> {
  const rows = await db
    .select()
    .from(portfolioSnapshots)
    .orderBy(desc(portfolioSnapshots.asOf), desc(portfolioSnapshots.createdAt))
    .limit(Math.max(1, limit));
  return rows.map(toSnapshot);
}
