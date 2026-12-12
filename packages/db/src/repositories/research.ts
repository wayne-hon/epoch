import {
  CostModelSchema,
  type CreateExperimentInput,
  type CreateGateRecordInput,
  type CreateHypothesisInput,
  type CreateTrialInput,
  type Experiment,
  type ExperimentStatus,
  GateCheckSchema,
  type GateRecord,
  type Hypothesis,
  type HypothesisStatus,
  SplitConfigSchema,
  StrategySpecSchema,
  type Trial,
  TrialMetricsSchema,
  TrialParamsSchema,
} from "@epoch/core";
import { asc, count, desc, eq } from "drizzle-orm";
import {
  researchExperiments,
  researchGates,
  researchHypotheses,
  researchTrials,
} from "../schema/research";
import { toDateOrNull, toIsoString, toIsoStringOrNull } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for the research ledger.
 *
 * All writes go through Drizzle's typed builder. The two PG-only constructs
 * were replaced during the SQLite migration:
 * - `SELECT … FOR UPDATE` -> `db.transaction(fn, { behavior: "immediate" })`,
 *   which takes SQLite's write lock up front (single-writer semantics).
 * - `stddev_samp(metrics ->> 'sharpe')` -> `json_extract`-free application-side
 *   statistics ({@link getTrialHistoryStats}): the JSON document is read with
 *   the typed column and the sample standard deviation is computed in JS, as
 *   `docs/design/database.md` §3 prescribes for aggregates.
 *
 * Returned rows are typed as the `@epoch/core` contracts (ISO timestamps), so
 * the zod schema and the database columns cannot drift apart silently.
 */

export interface ListHypothesesOptions {
  status?: HypothesisStatus;
  limit?: number;
  offset?: number;
}

/* -------------------------------------------------------------------------- */
/* Row -> @epoch/core mappings (SQLite stores timestamps as epoch millis)      */
/* -------------------------------------------------------------------------- */

function toHypothesis(row: typeof researchHypotheses.$inferSelect): Hypothesis {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

function toExperiment(row: typeof researchExperiments.$inferSelect): Experiment {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

function toTrial(row: typeof researchTrials.$inferSelect): Trial {
  return { ...row, createdAt: toIsoString(row.createdAt) };
}

function toGateRecord(row: typeof researchGates.$inferSelect): GateRecord {
  return {
    ...row,
    decidedAt: toIsoStringOrNull(row.decidedAt),
    createdAt: toIsoString(row.createdAt),
  };
}

/* -------------------------------------------------------------------------- */
/* Hypotheses                                                                  */
/* -------------------------------------------------------------------------- */

export async function createHypothesis(db: Db, input: CreateHypothesisInput): Promise<Hypothesis> {
  const [row] = await db
    .insert(researchHypotheses)
    .values({
      title: input.title,
      economicClaim: input.economicClaim,
      dependentVariable: input.dependentVariable,
      predictors: input.predictors,
      sampleFrom: input.sampleFrom,
      sampleTo: input.sampleTo,
      nullHypothesis: input.nullHypothesis,
      economicStory: input.economicStory,
      status: input.status ?? "draft",
      authorId: input.authorId ?? null,
    })
    .returning();
  if (!row) throw new Error("Failed to create research hypothesis");
  return toHypothesis(row);
}

export async function listHypotheses(
  db: Db,
  options: ListHypothesesOptions = {},
): Promise<Hypothesis[]> {
  const rows = await db
    .select()
    .from(researchHypotheses)
    .where(options.status ? eq(researchHypotheses.status, options.status) : undefined)
    .orderBy(desc(researchHypotheses.createdAt))
    .limit(options.limit ?? 50)
    .offset(options.offset ?? 0);
  return rows.map(toHypothesis);
}

export async function getHypothesis(db: Db, id: string): Promise<Hypothesis | null> {
  const [row] = await db
    .select()
    .from(researchHypotheses)
    .where(eq(researchHypotheses.id, id))
    .limit(1);
  return row ? toHypothesis(row) : null;
}

export async function setHypothesisStatus(
  db: Db,
  id: string,
  status: HypothesisStatus,
): Promise<Hypothesis | null> {
  const [row] = await db
    .update(researchHypotheses)
    .set({ status })
    .where(eq(researchHypotheses.id, id))
    .returning();
  return row ? toHypothesis(row) : null;
}

/* -------------------------------------------------------------------------- */
/* Experiments                                                                 */
/* -------------------------------------------------------------------------- */

export async function createExperiment(db: Db, input: CreateExperimentInput): Promise<Experiment> {
  const [row] = await db
    .insert(researchExperiments)
    .values({
      hypothesisId: input.hypothesisId,
      // Parse so JSON defaults are materialised and the stored document is
      // guaranteed to satisfy the core contract.
      strategySpec: StrategySpecSchema.parse(input.strategySpec),
      splitConfig: SplitConfigSchema.parse(input.splitConfig),
      costModel: CostModelSchema.parse(input.costModel),
      status: input.status ?? "draft",
      trials: 0,
    })
    .returning();
  if (!row) throw new Error("Failed to create research experiment");
  return toExperiment(row);
}

export async function listExperiments(db: Db, hypothesisId?: string): Promise<Experiment[]> {
  const rows = await db
    .select()
    .from(researchExperiments)
    .where(hypothesisId ? eq(researchExperiments.hypothesisId, hypothesisId) : undefined)
    .orderBy(desc(researchExperiments.createdAt));
  return rows.map(toExperiment);
}

export async function getExperiment(db: Db, id: string): Promise<Experiment | null> {
  const [row] = await db
    .select()
    .from(researchExperiments)
    .where(eq(researchExperiments.id, id))
    .limit(1);
  return row ? toExperiment(row) : null;
}

export async function updateExperimentStatus(
  db: Db,
  id: string,
  status: ExperimentStatus,
): Promise<Experiment | null> {
  const [row] = await db
    .update(researchExperiments)
    .set({ status })
    .where(eq(researchExperiments.id, id))
    .returning();
  return row ? toExperiment(row) : null;
}

/* -------------------------------------------------------------------------- */
/* Trials                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Appends one trial with the next dense sequence number.
 *
 * The transaction opens with `BEGIN IMMEDIATE`, taking SQLite's write lock for
 * the duration (the SQLite replacement for `SELECT … FOR UPDATE`), so two
 * concurrent writers cannot both compute `seq = max + 1`; the unique index on
 * `(experiment_id, seq)` is the final backstop. The experiment's denormalised
 * `trials` counter is bumped in the same transaction, which is what makes the
 * DSR trial count honest.
 */
export async function appendTrial(
  db: Db,
  experimentId: string,
  input: CreateTrialInput,
): Promise<Trial> {
  const params = TrialParamsSchema.parse(input.params);
  const metrics = TrialMetricsSchema.parse(input.metrics);

  const row = await db.transaction(
    async (tx) => {
      const [experiment] = await tx
        .select({ id: researchExperiments.id, trials: researchExperiments.trials })
        .from(researchExperiments)
        .where(eq(researchExperiments.id, experimentId));
      if (!experiment) throw new Error(`Research experiment ${experimentId} was not found`);

      const [last] = await tx
        .select({ seq: researchTrials.seq })
        .from(researchTrials)
        .where(eq(researchTrials.experimentId, experimentId))
        .orderBy(desc(researchTrials.seq))
        .limit(1);
      const seq = (last?.seq ?? 0) + 1;

      const [trial] = await tx
        .insert(researchTrials)
        .values({
          experimentId,
          seq,
          params,
          metrics,
          outcome: input.outcome,
          reason: input.reason ?? null,
        })
        .returning();
      if (!trial) throw new Error("Failed to append research trial");

      await tx
        .update(researchExperiments)
        .set({ trials: experiment.trials + 1 })
        .where(eq(researchExperiments.id, experimentId));

      return trial;
    },
    { behavior: "immediate" },
  );

  return toTrial(row);
}

export async function listTrials(db: Db, experimentId: string): Promise<Trial[]> {
  const rows = await db
    .select()
    .from(researchTrials)
    .where(eq(researchTrials.experimentId, experimentId))
    .orderBy(asc(researchTrials.seq));
  return rows.map(toTrial);
}

export async function countTrials(db: Db, experimentId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(researchTrials)
    .where(eq(researchTrials.experimentId, experimentId));
  return Number(row?.value ?? 0);
}

/* -------------------------------------------------------------------------- */
/* Trial history across a hypothesis (DSR input)                              */
/* -------------------------------------------------------------------------- */

/**
 * Every trial registered under a hypothesis, across all of its experiments.
 *
 * The Deflated Sharpe Ratio is only honest if it is deflated by the whole
 * search, not just by the trials of one experiment, so the ledger is readable
 * at the hypothesis level. Rows are ordered by `createdAt` ascending;
 * `experimentId` and `seq` are tie-breakers that make the order total and
 * deterministic when two trials land on the same timestamp.
 */
export async function listTrialsByHypothesis(db: Db, hypothesisId: string): Promise<Trial[]> {
  const rows = await db
    .select({
      id: researchTrials.id,
      experimentId: researchTrials.experimentId,
      seq: researchTrials.seq,
      params: researchTrials.params,
      metrics: researchTrials.metrics,
      outcome: researchTrials.outcome,
      reason: researchTrials.reason,
      createdAt: researchTrials.createdAt,
    })
    .from(researchTrials)
    .innerJoin(researchExperiments, eq(researchTrials.experimentId, researchExperiments.id))
    .where(eq(researchExperiments.hypothesisId, hypothesisId))
    .orderBy(
      asc(researchTrials.createdAt),
      asc(researchTrials.experimentId),
      asc(researchTrials.seq),
    );
  return rows.map((row) => ({ ...row, createdAt: toIsoString(row.createdAt) }));
}

export interface TrialHistoryStats {
  /** Number of trials registered under the hypothesis, across every experiment. */
  count: number;
  /**
   * Sample standard deviation (n − 1 denominator) of the annualised Sharpe
   * ratios recorded on those trials. `null` when fewer than two trials exist,
   * because dispersion is undefined with a single observation.
   */
  sharpeStd: number | null;
}

/**
 * Dispersion of the recorded trial Sharpes — the input `expectedMaxSharpe()`
 * needs to build the DSR benchmark.
 *
 * `TrialMetrics.sharpe` is an annualised Sharpe (that is what the quant engine
 * writes), so `sharpeStd` is the sample standard deviation in annualised units.
 * Callers that feed the per-period Sharpe into the DSR formula convert it with
 * `sharpeStd / sqrt(periodsPerYear)`, exactly as the API validation service
 * already does.
 *
 * SQLite has no `stddev_samp` aggregate (and `docs/design/database.md` §3 says to
 * aggregate in the application layer), so the trial metrics are read through
 * the typed JSON column and the sample standard deviation is computed here.
 */
export async function getTrialHistoryStats(
  db: Db,
  hypothesisId: string,
): Promise<TrialHistoryStats> {
  const rows = await db
    .select({ metrics: researchTrials.metrics })
    .from(researchTrials)
    .innerJoin(researchExperiments, eq(researchTrials.experimentId, researchExperiments.id))
    .where(eq(researchExperiments.hypothesisId, hypothesisId));

  const total = rows.length;
  const sharpes = rows
    .map((row) => Number(row.metrics?.sharpe))
    .filter((value) => Number.isFinite(value));

  if (total < 2 || sharpes.length < 2) return { count: total, sharpeStd: null };

  const mean = sharpes.reduce((sum, value) => sum + value, 0) / sharpes.length;
  const variance =
    sharpes.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (sharpes.length - 1);
  const sharpeStd = Math.sqrt(variance);

  return {
    count: total,
    sharpeStd: Number.isFinite(sharpeStd) ? sharpeStd : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Gates                                                                       */
/* -------------------------------------------------------------------------- */

export async function recordGate(db: Db, input: CreateGateRecordInput): Promise<GateRecord> {
  const [row] = await db
    .insert(researchGates)
    .values({
      experimentId: input.experimentId,
      gate: input.gate,
      status: input.status ?? "pending",
      checks: (input.checks ?? []).map((check) => GateCheckSchema.parse(check)),
      decidedBy: input.decidedBy ?? null,
      decidedAt: toDateOrNull(input.decidedAt ?? null),
      note: input.note ?? null,
    })
    .returning();
  if (!row) throw new Error("Failed to record research gate");
  return toGateRecord(row);
}

export async function listGates(db: Db, experimentId: string): Promise<GateRecord[]> {
  const rows = await db
    .select()
    .from(researchGates)
    .where(eq(researchGates.experimentId, experimentId))
    .orderBy(asc(researchGates.createdAt));
  return rows.map(toGateRecord);
}
