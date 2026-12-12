import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { paperAccounts } from "./paper";

/**
 * Gate evidence attached to a *strategy*, not to a research experiment.
 *
 * `research_gates` (see `./research.ts`) requires an `experiment_id`, because a
 * code gate is decided inside the research ledger. GATE 02/03 are different: the
 * evidence is a live paper book (`paper_accounts.strategy_id`) and the verdict
 * has to survive independently of any experiment. Forcing a synthetic experiment
 * row just to hang a paper gate off it would corrupt the trial count that the
 * deflated Sharpe ratio depends on, so the two ledgers stay separate:
 *
 * - `research_gates` = "did this code/experiment clear the statistical bar?"
 * - `strategy_gates` = "did this strategy's lived book clear the promotion bar?"
 *
 * One row is one evaluation of one gate for one account. `strategy_id` is an
 * application-level key (copy of `paper_accounts.strategy_id`, no FK) exactly
 * like `strategy_state`; `account_id` is the evidence source and cascades, so
 * deleting a paper book removes its gate evidence instead of leaving orphans.
 *
 * Idempotency: `(account_id, gate, evaluated_day)` is unique. Re-evaluating the
 * same gate for the same account on the same UTC day *replaces* the verdict in
 * place (the row id and `created_at` stay, `evaluated_at`/status/metrics move to
 * the latest read). A gate read is a snapshot of "what the ledger proves right
 * now", so keeping two verdicts from the same day would only create ambiguity
 * about which one promoted the strategy. `evaluated_day` is the UTC calendar key
 * of `evaluated_at`; it is stored instead of using an expression index so the
 * constraint is readable in the DDL and usable by SQLite's upsert target.
 *
 * SQLite mapping follows `docs/design/database.md`: enums as `text` + CHECK, timestamps
 * as UTC epoch milliseconds, JSON documents as `text({ mode: "json" })`.
 */

export const STRATEGY_GATE_CODES = ["paper", "small_capital"] as const;
export type StrategyGateCode = (typeof STRATEGY_GATE_CODES)[number];

export const STRATEGY_GATE_STATUSES = ["passed", "failed", "pending"] as const;
export type StrategyGateStatus = (typeof STRATEGY_GATE_STATUSES)[number];

/**
 * Metrics produced by `evaluatePaperGate` in `@epoch/quant`.
 *
 * Declared structurally here (instead of importing `@epoch/quant`) so the
 * persistence layer keeps its dependency direction: db does not depend on the
 * quant engine, and the two shapes are checked by assignment where they meet.
 */
export interface StrategyGateMetrics {
  /** Number of distinct daily NAV observations in the evaluated window. */
  days: number;
  /** End-to-NAV return; null when there is no usable NAV. */
  cumulativeReturn: number | null;
  /** Max drawdown as a positive magnitude (0.18 = 18%); null with no series. */
  maxDrawdown: number | null;
  /** Share of up days; null with fewer than two returns. */
  dailyWinRate: number | null;
  /** Average daily notional / NAV; null when NAV or fills are missing. */
  averageTurnover: number | null;
  /** Absolute return gap versus the backtest; null without a reference. */
  backtestDeviation: number | null;
}

/** One pass/fail row of the gate evaluation (mirrors `PaperGateCheck`). */
export interface StrategyGateCheck {
  label: string;
  passed: boolean;
  value: number;
  threshold: number;
  unit: "days" | "percent" | "ratio" | "count";
}

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`"${column}" in (${values.map((value) => `'${value}'`).join(", ")})`);

export const strategyGates = sqliteTable(
  "strategy_gates",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Strategy the evidence belongs to; application-level key (no FK). */
    strategyId: text("strategy_id").notNull(),
    /** Paper account the verdict was computed from (the evidence source). */
    accountId: text("account_id")
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    gate: text("gate", { enum: STRATEGY_GATE_CODES }).notNull(),
    status: text("status", { enum: STRATEGY_GATE_STATUSES }).notNull(),
    /** Derived gate metrics (seen, not config). */
    metrics: text("metrics", { mode: "json" }).$type<StrategyGateMetrics>().notNull(),
    /** Every check that produced the verdict, including the ones that passed. */
    checks: text("checks", { mode: "json" }).$type<StrategyGateCheck[]>().notNull(),
    /** Human-readable reasons for failed/pending; empty when passed. */
    reasons: text("reasons", { mode: "json" }).$type<string[]>().notNull(),
    /** When the verdict was computed (UTC). */
    evaluatedAt: integer("evaluated_at", { mode: "timestamp_ms" }).notNull(),
    /** UTC calendar key (`YYYY-MM-DD`) of `evaluated_at`, for same-day replace. */
    evaluatedDay: text("evaluated_day").notNull(),
    /** First time this day's verdict became evidence (kept across a re-evaluation). */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    // The upsert target: one verdict per account/gate/day, replaced in place.
    uniqueIndex("strategy_gates_account_gate_day_idx").on(
      table.accountId,
      table.gate,
      table.evaluatedDay,
    ),
    /** "What has this strategy proven, and when" walks this index. */
    index("strategy_gates_strategy_gate_created_idx").on(
      table.strategyId,
      table.gate,
      table.createdAt,
    ),
    /** Latest-per-account reads (the account detail and promotion checks). */
    index("strategy_gates_account_evaluated_idx").on(table.accountId, table.evaluatedAt),
    check("strategy_gates_gate_check", inList("gate", STRATEGY_GATE_CODES)),
    check("strategy_gates_status_check", inList("status", STRATEGY_GATE_STATUSES)),
  ],
);

export type StrategyGateRow = typeof strategyGates.$inferSelect;
export type NewStrategyGateRow = typeof strategyGates.$inferInsert;
