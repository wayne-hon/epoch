import { randomUUID } from "node:crypto";
import type {
  CostModel,
  GateCheck,
  SplitConfig,
  StrategySpec,
  TrialMetrics,
  TrialParams,
} from "@epoch/core";
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

/**
 * Research ledger.
 *
 * The chain is hypotheses -> experiments -> trials, with gate records hanging
 * off an experiment. Every trial is stored, including rejected and aborted
 * ones, because the deflated Sharpe ratio is only honest if the trial count is.
 *
 * SQLite mapping: `enum` becomes `text` + CHECK (union kept in TS), `jsonb`
 * becomes `text({ mode: "json" })` (drizzle parses on read / stringifies on
 * write), `timestamptz` becomes epoch milliseconds.
 */

export const HYPOTHESIS_STATUSES = ["draft", "approved", "rejected", "archived"] as const;
export const EXPERIMENT_STATUSES = ["draft", "validated", "rejected", "paper", "live"] as const;
export const TRIAL_OUTCOMES = ["accepted", "rejected", "aborted"] as const;
export const GATE_CODES = ["code", "paper", "small_capital"] as const;
export const GATE_STATUSES = ["passed", "failed", "pending"] as const;

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`"${column}" in (${values.map((value) => `'${value}'`).join(", ")})`);

export const researchHypotheses = sqliteTable(
  "research_hypotheses",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    title: text("title").notNull(),
    economicClaim: text("economic_claim").notNull(),
    dependentVariable: text("dependent_variable").notNull(),
    predictors: text("predictors", { mode: "json" }).$type<string[]>().notNull(),
    sampleFrom: text("sample_from").notNull(),
    sampleTo: text("sample_to").notNull(),
    nullHypothesis: text("null_hypothesis").notNull(),
    economicStory: text("economic_story").notNull(),
    status: text("status", { enum: HYPOTHESIS_STATUSES }).notNull().default("draft"),
    authorId: text("author_id").references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("research_hypotheses_status_idx").on(table.status),
    index("research_hypotheses_author_idx").on(table.authorId),
    index("research_hypotheses_created_idx").on(table.createdAt),
    check("research_hypotheses_status_check", inList("status", HYPOTHESIS_STATUSES)),
  ],
);

export const researchExperiments = sqliteTable(
  "research_experiments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    hypothesisId: text("hypothesis_id")
      .notNull()
      .references(() => researchHypotheses.id, { onDelete: "cascade" }),
    strategySpec: text("strategy_spec", { mode: "json" }).$type<StrategySpec>().notNull(),
    splitConfig: text("split_config", { mode: "json" }).$type<SplitConfig>().notNull(),
    costModel: text("cost_model", { mode: "json" }).$type<CostModel>().notNull(),
    status: text("status", { enum: EXPERIMENT_STATUSES }).notNull().default("draft"),
    /** Denormalised, transactionally maintained count of registered trials. */
    trials: integer("trials").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("research_experiments_hypothesis_idx").on(table.hypothesisId),
    index("research_experiments_status_idx").on(table.status),
    index("research_experiments_created_idx").on(table.createdAt),
    check("research_experiments_status_check", inList("status", EXPERIMENT_STATUSES)),
  ],
);

export const researchTrials = sqliteTable(
  "research_trials",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    experimentId: text("experiment_id")
      .notNull()
      .references(() => researchExperiments.id, { onDelete: "cascade" }),
    /** 1-based dense sequence per experiment. */
    seq: integer("seq").notNull(),
    params: text("params", { mode: "json" }).$type<TrialParams>().notNull(),
    metrics: text("metrics", { mode: "json" }).$type<TrialMetrics>().notNull(),
    outcome: text("outcome", { enum: TRIAL_OUTCOMES }).notNull(),
    reason: text("reason"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("research_trials_experiment_seq_idx").on(table.experimentId, table.seq),
    check("research_trials_outcome_check", inList("outcome", TRIAL_OUTCOMES)),
  ],
);

export const researchGates = sqliteTable(
  "research_gates",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    experimentId: text("experiment_id")
      .notNull()
      .references(() => researchExperiments.id, { onDelete: "cascade" }),
    gate: text("gate", { enum: GATE_CODES }).notNull(),
    status: text("status", { enum: GATE_STATUSES }).notNull().default("pending"),
    checks: text("checks", { mode: "json" }).$type<GateCheck[]>().notNull(),
    decidedBy: text("decided_by"),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("research_gates_experiment_idx").on(table.experimentId),
    index("research_gates_gate_idx").on(table.gate, table.status),
    check("research_gates_gate_check", inList("gate", GATE_CODES)),
    check("research_gates_status_check", inList("status", GATE_STATUSES)),
  ],
);

export type HypothesisRow = typeof researchHypotheses.$inferSelect;
export type NewHypothesisRow = typeof researchHypotheses.$inferInsert;
export type ExperimentRow = typeof researchExperiments.$inferSelect;
export type NewExperimentRow = typeof researchExperiments.$inferInsert;
export type TrialRow = typeof researchTrials.$inferSelect;
export type NewTrialRow = typeof researchTrials.$inferInsert;
export type GateRecordRow = typeof researchGates.$inferSelect;
export type NewGateRecordRow = typeof researchGates.$inferInsert;
