import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Strategy lifecycle persistence.
 *
 * Two tables, two different jobs:
 *
 * - `strategy_state` is the *current* lifecycle position of a strategy
 *   (`draft → probation → active → weighted`, any non-terminal state may retire).
 *   `version` is bumped on every accepted transition so a consumer can tell a
 *   stale read from the current one without a separate history table; the audit
 *   log already records the transition history immutably.
 * - `strategy_graveyard` is the *post-mortem*: why a strategy was buried
 *   (`data | logic | cost | luck`) with its evidence. `(strategy_id, reason_code)`
 *   is the primary key, so the same cause can only be recorded once per strategy
 *   — re-burying is idempotent instead of inflating the graveyard.
 *
 * SQLite mapping follows `docs/design/database.md`: enums as `text` + CHECK, timestamps
 * as UTC epoch milliseconds.
 */

export const STRATEGY_STATES = ["draft", "probation", "active", "weighted", "retired"] as const;
export type StrategyState = (typeof STRATEGY_STATES)[number];

export const STRATEGY_GRAVEYARD_REASONS = ["data", "logic", "cost", "luck"] as const;
export type StrategyGraveyardReason = (typeof STRATEGY_GRAVEYARD_REASONS)[number];

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`"${column}" in (${values.map((value) => `'${value}'`).join(", ")})`);

export const strategyState = sqliteTable(
  "strategy_state",
  {
    /** Caller-minted strategy id (slug/uuid); not a foreign key by design. */
    strategyId: text("strategy_id").primaryKey(),
    state: text("state", { enum: STRATEGY_STATES }).notNull().default("draft"),
    /** Monotonic transition counter, starting at 1 when the strategy is created. */
    version: integer("version").notNull().default(1),
    /** Why the strategy is in this state (human note). */
    reason: text("reason"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("strategy_state_state_idx").on(table.state),
    index("strategy_state_updated_idx").on(table.updatedAt),
    check("strategy_state_state_check", inList("state", STRATEGY_STATES)),
  ],
);

export const strategyGraveyard = sqliteTable(
  "strategy_graveyard",
  {
    strategyId: text("strategy_id").notNull(),
    /** Cause of death; one row per cause per strategy (see composite PK). */
    reasonCode: text("reason_code", { enum: STRATEGY_GRAVEYARD_REASONS }).notNull(),
    /** What convinced us — a post-mortem note, experiment ids, metrics, … */
    evidence: text("evidence").notNull(),
    retiredAt: integer("retired_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.strategyId, table.reasonCode] }),
    index("strategy_graveyard_reason_idx").on(table.reasonCode),
    index("strategy_graveyard_retired_idx").on(table.retiredAt),
    check("strategy_graveyard_reason_check", inList("reason_code", STRATEGY_GRAVEYARD_REASONS)),
  ],
);

export type StrategyStateRow = typeof strategyState.$inferSelect;
export type NewStrategyStateRow = typeof strategyState.$inferInsert;
export type StrategyGraveyardRow = typeof strategyGraveyard.$inferSelect;
export type NewStrategyGraveyardRow = typeof strategyGraveyard.$inferInsert;
