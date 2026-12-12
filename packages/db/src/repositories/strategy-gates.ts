import { and, asc, desc, eq } from "drizzle-orm";
import { paperAccounts } from "../schema/paper";
import {
  STRATEGY_GATE_CODES,
  STRATEGY_GATE_STATUSES,
  type StrategyGateCheck,
  type StrategyGateCode,
  type StrategyGateMetrics,
  type StrategyGateStatus,
  strategyGates,
} from "../schema/strategy_gates";
import { toIsoDateKey, toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for the strategy-scoped GATE 02/03 ledger.
 *
 * This is the *promotion* evidence, not the research evidence: one row says
 * "gate X for account Y was re-evaluated at time T and the verdict was Z". The
 * rows are the input to `strategy_state` transitions (probation → active,
 * active → weighted) and they outlive the HTTP request that computed them, which
 * is the whole point of this table — a promotion must be justified by a stored
 * verdict, not by a response the operator saw once.
 *
 * Two invariants are enforced here rather than left to callers:
 *
 * 1. **The strategy id is never caller-supplied.** It is read from the paper
 *    account inside the same `BEGIN IMMEDIATE` transaction, so a gate row cannot
 *    be attributed to a strategy the account does not track.
 * 2. **Same account + gate + UTC day replaces in place.** The unique index on
 *    `(account_id, gate, evaluated_day)` is the upsert target; the row id and
 *    `created_at` survive a re-evaluation, so "the record from today" is a
 *    stable identity even when its verdict was corrected later that day.
 */

/* -------------------------------------------------------------------------- */
/* Contracts                                                                   */
/* -------------------------------------------------------------------------- */

export type { StrategyGateCheck, StrategyGateCode, StrategyGateMetrics, StrategyGateStatus };

/** One stored gate verdict (repository contract uses ISO timestamps). */
export interface StrategyGateRecord {
  id: string;
  strategyId: string;
  accountId: string;
  gate: StrategyGateCode;
  status: StrategyGateStatus;
  metrics: StrategyGateMetrics;
  checks: StrategyGateCheck[];
  reasons: string[];
  /** ISO-8601 timestamp of the evaluation. */
  evaluatedAt: string;
  /** UTC calendar key of `evaluatedAt` (`YYYY-MM-DD`). */
  evaluatedDay: string;
  /** ISO-8601 timestamp of the first write for this day. */
  createdAt: string;
}

export interface UpsertStrategyGateInput {
  /** Paper book the verdict was computed from; must exist. */
  accountId: string;
  gate: StrategyGateCode;
  status: StrategyGateStatus;
  metrics: StrategyGateMetrics;
  checks: readonly StrategyGateCheck[];
  reasons: readonly string[];
  /** Evaluation time; defaults to now. */
  evaluatedAt?: Date;
}

export interface ListStrategyGatesOptions {
  strategyId?: string;
  accountId?: string;
  gate?: StrategyGateCode;
  /** Maximum number of rows; defaults to 50. */
  limit?: number;
  /** Rows to skip; defaults to 0. */
  offset?: number;
}

/** Latest verdict per promotion gate for one account. */
export interface LatestStrategyGates {
  paper: StrategyGateRecord | null;
  smallCapital: StrategyGateRecord | null;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const GATE_UNITS = ["days", "percent", "ratio", "count"] as const;

function assertFiniteOrNull(value: number | null, field: string): void {
  if (value !== null && !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number or null`);
  }
}

function assertMetrics(metrics: StrategyGateMetrics): void {
  if (!Number.isInteger(metrics.days) || metrics.days < 0) {
    throw new Error("metrics.days must be a non-negative integer");
  }
  assertFiniteOrNull(metrics.cumulativeReturn, "metrics.cumulativeReturn");
  assertFiniteOrNull(metrics.maxDrawdown, "metrics.maxDrawdown");
  assertFiniteOrNull(metrics.dailyWinRate, "metrics.dailyWinRate");
  assertFiniteOrNull(metrics.averageTurnover, "metrics.averageTurnover");
  assertFiniteOrNull(metrics.backtestDeviation, "metrics.backtestDeviation");
}

function assertChecks(checks: readonly StrategyGateCheck[]): void {
  for (const check of checks) {
    if (typeof check.label !== "string" || check.label.trim().length === 0) {
      throw new Error("checks[].label must not be empty");
    }
    if (typeof check.passed !== "boolean") throw new Error("checks[].passed must be a boolean");
    if (!Number.isFinite(check.value) || !Number.isFinite(check.threshold)) {
      throw new Error("checks[].value/threshold must be finite numbers");
    }
    if (!GATE_UNITS.includes(check.unit)) {
      throw new Error(`Unknown gate check unit "${String(check.unit)}"`);
    }
  }
}

function assertReasons(reasons: readonly string[]): void {
  for (const reason of reasons) {
    if (typeof reason !== "string" || reason.trim().length === 0) {
      throw new Error("reasons[] must contain non-empty strings");
    }
  }
}

function toRecord(row: typeof strategyGates.$inferSelect): StrategyGateRecord {
  return {
    ...row,
    evaluatedAt: toIsoString(row.evaluatedAt),
    createdAt: toIsoString(row.createdAt),
  };
}

/* -------------------------------------------------------------------------- */
/* Writes                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Records (or re-records) one gate verdict for a paper account.
 *
 * Returns `null` when the account does not exist — the HTTP layer's 404 — rather
 * than surfacing a bare foreign-key error. The strategy id is copied from the
 * account row in the same transaction, so it can never disagree with
 * `paper_accounts.strategy_id`.
 *
 * Re-evaluating the same gate for the same account on the same UTC day updates
 * the existing row (`id` and `created_at` preserved) instead of appending a
 * second verdict for the day; see the module comment for why.
 */
export async function upsertStrategyGate(
  db: Db,
  input: UpsertStrategyGateInput,
): Promise<StrategyGateRecord | null> {
  if (!STRATEGY_GATE_CODES.includes(input.gate)) {
    throw new Error(`Unknown strategy gate "${String(input.gate)}"`);
  }
  if (!STRATEGY_GATE_STATUSES.includes(input.status)) {
    throw new Error(`Unknown strategy gate status "${String(input.status)}"`);
  }
  assertMetrics(input.metrics);
  assertChecks(input.checks);
  assertReasons(input.reasons);

  const evaluatedAt = input.evaluatedAt ?? new Date();
  if (Number.isNaN(evaluatedAt.getTime())) throw new Error("evaluatedAt must be a valid date");
  const evaluatedDay = toIsoDateKey(evaluatedAt);

  return db.transaction(
    async (tx) => {
      const [account] = await tx
        .select({ id: paperAccounts.id, strategyId: paperAccounts.strategyId })
        .from(paperAccounts)
        .where(eq(paperAccounts.id, input.accountId))
        .limit(1);
      if (!account) return null;

      const [row] = await tx
        .insert(strategyGates)
        .values({
          strategyId: account.strategyId,
          accountId: account.id,
          gate: input.gate,
          status: input.status,
          metrics: input.metrics,
          checks: [...input.checks],
          reasons: [...input.reasons],
          evaluatedAt,
          evaluatedDay,
        })
        .onConflictDoUpdate({
          target: [strategyGates.accountId, strategyGates.gate, strategyGates.evaluatedDay],
          // `created_at` is intentionally not touched: it records when this
          // day's evidence first arrived, not when it was last corrected.
          set: {
            strategyId: account.strategyId,
            status: input.status,
            metrics: input.metrics,
            checks: [...input.checks],
            reasons: [...input.reasons],
            evaluatedAt,
          },
        })
        .returning();
      if (!row) throw new Error("Failed to upsert strategy gate");
      return toRecord(row);
    },
    { behavior: "immediate" },
  );
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                       */
/* -------------------------------------------------------------------------- */

/** Newest-first list, optionally narrowed by strategy, account or gate. */
export async function listStrategyGates(
  db: Db,
  options: ListStrategyGatesOptions = {},
): Promise<StrategyGateRecord[]> {
  const conditions = [
    options.strategyId ? eq(strategyGates.strategyId, options.strategyId) : undefined,
    options.accountId ? eq(strategyGates.accountId, options.accountId) : undefined,
    options.gate ? eq(strategyGates.gate, options.gate) : undefined,
  ].filter((condition) => condition !== undefined);

  const rows = await db
    .select()
    .from(strategyGates)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(strategyGates.evaluatedAt), asc(strategyGates.id))
    .limit(options.limit ?? 50)
    .offset(options.offset ?? 0);
  return rows.map(toRecord);
}

/** The newest verdict of one gate for one account, or null when never evaluated. */
export async function getLatestStrategyGate(
  db: Db,
  accountId: string,
  gate: StrategyGateCode,
): Promise<StrategyGateRecord | null> {
  const [row] = await db
    .select()
    .from(strategyGates)
    .where(and(eq(strategyGates.accountId, accountId), eq(strategyGates.gate, gate)))
    .orderBy(desc(strategyGates.evaluatedAt), desc(strategyGates.createdAt))
    .limit(1);
  return row ? toRecord(row) : null;
}

/**
 * Both promotion gates' latest verdicts for one account.
 *
 * Returns nulls when a gate was never evaluated; the absence is meaningful
 * ("no stored verdict"), so it is not replaced with a recomputed value here.
 */
export async function getLatestStrategyGates(
  db: Db,
  accountId: string,
): Promise<LatestStrategyGates> {
  const [paper, smallCapital] = await Promise.all([
    getLatestStrategyGate(db, accountId, "paper"),
    getLatestStrategyGate(db, accountId, "small_capital"),
  ]);
  return { paper, smallCapital };
}
