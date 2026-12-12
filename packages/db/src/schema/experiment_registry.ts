import { randomUUID } from "node:crypto";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { researchExperiments, researchHypotheses } from "./research";

/**
 * Reproducibility registry (the "experiment registry").
 *
 * Every validation run is registered with its exact inputs: the code version,
 * the SHA-256 of the canonicalised configuration, the data cut-off (`dataAsOf`),
 * the universe snapshot and the RNG seed. The unique
 * `(config_hash, data_as_of, seed)` index is the reproducibility contract: the
 * same three values can only ever name one run, so re-registering is idempotent
 * and two analysts cannot silently "discover" the same configuration twice.
 *
 * `runId` is separate from the triple and unique on its own: it is the id the
 * orchestrator/trial knows the run by (e.g. `trial:<uuid>`), while the triple is
 * the content address that survives re-runs.
 *
 * SQLite mapping follows `docs/design/database.md`: enums live as `text` + CHECK (the
 * union stays in TypeScript), JSON payloads as `text({ mode: "json" })`, and
 * timestamps as UTC epoch milliseconds exposed as `Date` rows.
 */

export const experimentRegistry = sqliteTable(
  "experiment_registry",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** Run identity minted by the caller; unique, survives deduplication. */
    runId: text("run_id").notNull(),
    hypothesisId: text("hypothesis_id").references(() => researchHypotheses.id, {
      onDelete: "set null",
    }),
    experimentId: text("experiment_id").references(() => researchExperiments.id, {
      onDelete: "set null",
    }),
    /** Version of the engine/code that produced the run (e.g. package version). */
    codeVersion: text("code_version").notNull(),
    /** sha256 over the canonical JSON of `config`; see `computeConfigHash`. */
    configHash: text("config_hash").notNull(),
    /** Data cut-off, `YYYY-MM-DD` — the latest bar date the run could see. */
    dataAsOf: text("data_as_of").notNull(),
    /** Frozen list of instruments/markets the run traded. */
    universeSnapshot: text("universe_snapshot", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
    /** RNG seed; 0 for deterministic engines. Part of the unique triple. */
    seed: integer("seed").notNull().default(0),
    /** Full canonicalisable configuration document (hash input). */
    config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("experiment_registry_triple_uq").on(table.configHash, table.dataAsOf, table.seed),
    uniqueIndex("experiment_registry_run_id_uq").on(table.runId),
    index("experiment_registry_experiment_idx").on(table.experimentId),
    index("experiment_registry_hypothesis_idx").on(table.hypothesisId),
    index("experiment_registry_created_idx").on(table.createdAt),
  ],
);

export type ExperimentRegistryRow = typeof experimentRegistry.$inferSelect;
export type NewExperimentRegistryRow = typeof experimentRegistry.$inferInsert;
