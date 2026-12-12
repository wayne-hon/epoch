import { and, asc, desc, eq } from "drizzle-orm";
import {
  STRATEGY_GRAVEYARD_REASONS,
  STRATEGY_STATES,
  type StrategyGraveyardReason,
  type StrategyState,
  strategyGraveyard,
  strategyState,
} from "../schema/strategy";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Strategy lifecycle persistence.
 *
 * The state machine is deliberately small and explicit: there is exactly one
 * legal way "up" the ladder (`draft → probation → active → weighted`), any
 * non-terminal state may retire, and `retired` is terminal. Anything else is an
 * {@link InvalidStrategyTransitionError} rather than a silent write, because a
 * lifecycle that accepts every transition is just a mutable text column.
 *
 * Why `weighted` can step back to `active`/`probation`: de-weighting a strategy
 * after regime change is normal portfolio hygiene, and forcing it through
 * `retired` would put a live strategy in the graveyard prematurely.
 */

export type { StrategyGraveyardReason, StrategyState };

/** Legal target states per current state; `retired` is terminal. */
export const STRATEGY_TRANSITIONS: Readonly<Record<StrategyState, readonly StrategyState[]>> = {
  draft: ["probation", "retired"],
  probation: ["active", "retired"],
  active: ["weighted", "probation", "retired"],
  weighted: ["active", "probation", "retired"],
  retired: [],
};

/** States that may be reached when the strategy is registered by its first transition. */
export const INITIAL_STRATEGY_STATES: readonly StrategyState[] = ["draft"];

/** Current lifecycle position of a strategy. */
export interface StrategyLifecycle {
  strategyId: string;
  state: StrategyState;
  /** Monotonic transition counter; 1 when the strategy is first created. */
  version: number;
  reason: string | null;
  /** ISO-8601 timestamp (repository contract; SQLite stores epoch millis). */
  updatedAt: string;
}

/** One post-mortem entry in the graveyard. */
export interface GraveyardEntry {
  strategyId: string;
  reasonCode: StrategyGraveyardReason;
  evidence: string;
  /** ISO-8601 timestamp (repository contract; SQLite stores epoch millis). */
  retiredAt: string;
}

export interface TransitionStrategyOptions {
  /** Human note explaining the transition; null when it needs no justification. */
  reason?: string | null;
}

export interface BuryStrategyInput {
  strategyId: string;
  reasonCode: StrategyGraveyardReason;
  evidence: string;
}

export interface BuryStrategyResult {
  burial: GraveyardEntry;
  /** True when this call inserted the row, false when it deduplicated. */
  created: boolean;
}

export interface ListGraveyardOptions {
  /** Maximum number of rows; defaults to 50. */
  limit?: number;
  /** Rows to skip; defaults to 0. */
  offset?: number;
}

/** The strategy id does not exist and the requested transition cannot create it. */
export class StrategyNotFoundError extends Error {
  constructor(readonly strategyId: string) {
    super(`Strategy "${strategyId}" was not found`);
    this.name = "StrategyNotFoundError";
  }
}

/** The transition is not in the state machine; nothing was written. */
export class InvalidStrategyTransitionError extends Error {
  constructor(
    readonly strategyId: string,
    readonly from: StrategyState | null,
    readonly to: StrategyState,
    readonly allowed: readonly StrategyState[],
  ) {
    super(
      from === null
        ? `Cannot start strategy "${strategyId}" in state "${to}" (allowed: ${allowed.join(", ")})`
        : `Cannot transition strategy "${strategyId}" from "${from}" to "${to}" (allowed: ${allowed.join(", ") || "none"})`,
    );
    this.name = "InvalidStrategyTransitionError";
  }
}

/* -------------------------------------------------------------------------- */
/* Mappings + normalisation                                                    */
/* -------------------------------------------------------------------------- */

function toLifecycle(row: typeof strategyState.$inferSelect): StrategyLifecycle {
  return {
    strategyId: row.strategyId,
    state: row.state,
    version: row.version,
    reason: row.reason,
    updatedAt: toIsoString(row.updatedAt),
  };
}

function toGraveyardEntry(row: typeof strategyGraveyard.$inferSelect): GraveyardEntry {
  return {
    strategyId: row.strategyId,
    reasonCode: row.reasonCode,
    evidence: row.evidence,
    retiredAt: toIsoString(row.retiredAt),
  };
}

function normalizeStrategyId(value: string): string {
  const strategyId = value.trim();
  if (strategyId.length === 0) throw new Error("strategyId must not be empty");
  return strategyId;
}

function normalizeReason(value: string | null | undefined): string | null {
  if (value == null) return null;
  const reason = value.trim();
  return reason.length > 0 ? reason : null;
}

/* -------------------------------------------------------------------------- */
/* State machine                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Moves a strategy to `to`, validating the transition against
 * {@link STRATEGY_TRANSITIONS}.
 *
 * `to: "draft"` is the only transition allowed for a strategy that does not
 * exist yet: it registers the strategy at version 1. Unknown strategies with any
 * other target throw {@link StrategyNotFoundError}; illegal transitions throw
 * {@link InvalidStrategyTransitionError} and leave the row untouched.
 *
 * The read-validate-write runs inside `BEGIN IMMEDIATE` so two concurrent
 * transitions cannot both pass validation against the same old state.
 */
export async function transitionStrategy(
  db: Db,
  strategyId: string,
  to: StrategyState,
  options: TransitionStrategyOptions = {},
): Promise<StrategyLifecycle> {
  const id = normalizeStrategyId(strategyId);
  if (!STRATEGY_STATES.includes(to)) {
    throw new Error(`Unknown strategy state "${String(to)}"`);
  }
  const reason = normalizeReason(options.reason);

  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select()
        .from(strategyState)
        .where(eq(strategyState.strategyId, id))
        .limit(1);

      if (!row) {
        if (!INITIAL_STRATEGY_STATES.includes(to)) throw new StrategyNotFoundError(id);
        const [created] = await tx
          .insert(strategyState)
          .values({ strategyId: id, state: to, version: 1, reason })
          .returning();
        if (!created) throw new Error("Failed to create strategy state");
        return toLifecycle(created);
      }

      const from = row.state;
      const allowed = STRATEGY_TRANSITIONS[from];
      if (!allowed.includes(to)) {
        throw new InvalidStrategyTransitionError(id, from, to, allowed);
      }

      const [updated] = await tx
        .update(strategyState)
        .set({ state: to, version: row.version + 1, reason, updatedAt: new Date() })
        .where(eq(strategyState.strategyId, id))
        .returning();
      if (!updated) throw new Error("Failed to transition strategy state");
      return toLifecycle(updated);
    },
    { behavior: "immediate" },
  );
}

/** Reads the current lifecycle position, or null when the strategy is unknown. */
export async function getStrategy(db: Db, strategyId: string): Promise<StrategyLifecycle | null> {
  const [row] = await db
    .select()
    .from(strategyState)
    .where(eq(strategyState.strategyId, normalizeStrategyId(strategyId)))
    .limit(1);
  return row ? toLifecycle(row) : null;
}

/* -------------------------------------------------------------------------- */
/* Graveyard                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Records a post-mortem, once per `(strategyId, reasonCode)`.
 *
 * The composite primary key makes the write idempotent: burying a strategy for
 * the same cause twice returns the original burial (`created: false`) instead of
 * inflating the graveyard. Different causes may be recorded separately — a
 * strategy can die of both `data` and `cost`.
 *
 * Burying does **not** mutate `strategy_state`; retiring is a separate,
 * explicit transition so the lifecycle history and the post-mortem stay
 * independently auditable.
 */
export async function buryStrategy(db: Db, input: BuryStrategyInput): Promise<BuryStrategyResult> {
  const strategyId = normalizeStrategyId(input.strategyId);
  if (!STRATEGY_GRAVEYARD_REASONS.includes(input.reasonCode)) {
    throw new Error(`Unknown graveyard reason "${String(input.reasonCode)}"`);
  }
  const evidence = input.evidence.trim();
  if (evidence.length === 0) throw new Error("evidence must not be empty");

  return db.transaction(
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(strategyGraveyard)
        .where(
          and(
            eq(strategyGraveyard.strategyId, strategyId),
            eq(strategyGraveyard.reasonCode, input.reasonCode),
          ),
        )
        .limit(1);
      if (existing) return { burial: toGraveyardEntry(existing), created: false };

      const [row] = await tx
        .insert(strategyGraveyard)
        .values({ strategyId, reasonCode: input.reasonCode, evidence })
        .returning();
      if (!row) throw new Error("Failed to bury strategy");
      return { burial: toGraveyardEntry(row), created: true };
    },
    { behavior: "immediate" },
  );
}

/** Lists burials newest first, with the strategy id as a deterministic tiebreak. */
export async function listGraveyard(
  db: Db,
  options: ListGraveyardOptions = {},
): Promise<GraveyardEntry[]> {
  const rows = await db
    .select()
    .from(strategyGraveyard)
    .orderBy(desc(strategyGraveyard.retiredAt), asc(strategyGraveyard.strategyId))
    .limit(options.limit ?? 50)
    .offset(options.offset ?? 0);
  return rows.map(toGraveyardEntry);
}
