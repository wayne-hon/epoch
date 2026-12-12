import type { Experiment, GateRecord, Hypothesis, Trial } from "@epoch/core";
import {
  appendTrial,
  countTrials,
  createExperiment,
  createHypothesis,
  type Db,
  getExperiment,
  getHypothesis,
  getTrialHistoryStats,
  listExperiments,
  listGates,
  listHypotheses,
  listTrials,
  recordGate,
  setHypothesisStatus,
  updateExperimentStatus,
} from "@epoch/db";
import { stdev } from "@epoch/quant";
import { notFound } from "../lib/errors";
import type { Locale } from "../lib/i18n";
import { executeValidation, type ValidationRequest } from "./validation";

export interface HypothesisListOptions {
  status?: Hypothesis["status"];
  limit?: number;
  offset?: number;
}

export interface ExperimentDetail {
  experiment: Experiment;
  trials: Trial[];
  gates: GateRecord[];
  trialCount: number;
}

export async function createHypothesisRecord(
  db: Db,
  input: Parameters<typeof createHypothesis>[1],
): Promise<Hypothesis> {
  return createHypothesis(db, input);
}

export async function listHypothesisRecords(
  db: Db,
  options: HypothesisListOptions = {},
): Promise<Hypothesis[]> {
  return listHypotheses(db, options);
}

export async function getHypothesisOrThrow(db: Db, id: string): Promise<Hypothesis> {
  const hypothesis = await getHypothesis(db, id);
  if (!hypothesis) throw notFound(`Unknown hypothesis "${id}"`);
  return hypothesis;
}

export async function changeHypothesisStatus(
  db: Db,
  id: string,
  status: Hypothesis["status"],
): Promise<Hypothesis> {
  await getHypothesisOrThrow(db, id);
  const updated = await setHypothesisStatus(db, id, status);
  if (!updated) throw notFound(`Unknown hypothesis "${id}"`);
  return updated;
}

export async function createExperimentRecord(
  db: Db,
  input: Parameters<typeof createExperiment>[1],
): Promise<Experiment> {
  await getHypothesisOrThrow(db, input.hypothesisId);
  return createExperiment(db, input);
}

export async function listExperimentRecords(db: Db, hypothesisId?: string): Promise<Experiment[]> {
  return listExperiments(db, hypothesisId);
}

export async function getExperimentDetail(db: Db, id: string): Promise<ExperimentDetail> {
  const experiment = await getExperiment(db, id);
  if (!experiment) throw notFound(`Unknown experiment "${id}"`);
  const [trials, gates, trialCount] = await Promise.all([
    listTrials(db, id),
    listGates(db, id),
    countTrials(db, id),
  ]);
  return { experiment, trials, gates, trialCount };
}

export async function appendExperimentTrial(
  db: Db,
  experimentId: string,
  input: Parameters<typeof appendTrial>[2],
): Promise<Trial> {
  const experiment = await getExperiment(db, experimentId);
  if (!experiment) throw notFound(`Unknown experiment "${experimentId}"`);
  const trial = await appendTrial(db, experimentId, input);
  if (trial.seq === 1 && experiment.status === "draft") {
    await updateExperimentStatus(db, experimentId, "validated");
  }
  return trial;
}

export interface ValidateExperimentResult {
  report: Awaited<ReturnType<typeof executeValidation>>;
  trial: Trial;
  trialCount: number;
}

/**
 * Who caused a validation run.
 *
 * The trial ledger is evidence, so a run must say whether a human asked for it
 * (`human`: the HTTP surface) or the agent tool did (`agent`). This is recorded
 * in the trial's `params` document instead of a new column: the parameter
 * document is already free-form JSON, so old rows stay readable and no
 * migration is needed.
 */
export type TrialSource = "human" | "agent";

export interface ValidationProvenance {
  source: TrialSource;
}

/**
 * Runs the validation engine and records the run as a trial.
 *
 * The trial registry is the point: every validation consumes one degree of
 * freedom, so DSR must be computed with an honest, persisted trial count rather
 * than a per-request guess.
 *
 * `provenance` defaults to `human` so the HTTP route keeps its previous
 * meaning; the agent tool passes `agent` explicitly. The source is stored on the
 * trial (`params.source`) so an agent-produced degree of freedom is never
 * mistaken for a human decision.
 *
 * `locale` is forwarded to the validation service so the returned report's
 * data-quality notes/warnings follow the request language; stored trial metrics
 * are language-free.
 */
export async function validateExperiment(
  db: Db,
  experimentId: string,
  overrides: Partial<ValidationRequest> = {},
  provenance: ValidationProvenance = { source: "human" },
  locale: Locale = "zh",
): Promise<ValidateExperimentResult> {
  const detail = await getExperimentDetail(db, experimentId);
  const spec = detail.experiment.strategySpec;

  /**
   * Honest trial accounting: every prior trial on this experiment is a degree of
   * freedom, so DSR is deflated with N + 1 rather than with the size of this
   * request's variant grid.
   */
  const history = await getTrialHistoryStats(db, detail.experiment.hypothesisId);
  const priorSharpes = detail.trials.map((trial) => trial.metrics.sharpe);
  const localStd = priorSharpes.length >= 2 ? stdev(priorSharpes) / Math.sqrt(252) : undefined;
  const trials = history.count + 1;
  const srStandardDeviation =
    history.sharpeStd != null ? history.sharpeStd / Math.sqrt(252) : localStd;

  const report = await executeValidation(
    db,
    {
      symbol: overrides.symbol ?? spec.symbol,
      fastPeriods: overrides.fastPeriods ?? [spec.fast],
      slowPeriods: overrides.slowPeriods ?? [spec.slow],
      folds: overrides.folds ?? detail.experiment.splitConfig.folds,
      capital: overrides.capital ?? 1_000_000,
      calibrate: overrides.calibrate ?? true,
      // Point-in-time pinning is a request-level override like the period grid:
      // omitting it keeps the pre-existing "latest stored history" behaviour.
      asOf: overrides.asOf,
      trials,
      srStandardDeviation,
    },
    {},
    locale,
  );

  const trial = await appendExperimentTrial(db, experimentId, {
    params: {
      symbol: spec.symbol,
      fast: spec.fast,
      slow: spec.slow,
      folds: detail.experiment.splitConfig.folds,
      // Provenance lives in the free-form params document: `human` for the HTTP
      // route, `agent` for the agent tool. Old trials simply lack the key.
      source: provenance.source,
    },
    metrics: {
      sharpe: report.selected.sharpe,
      dsr: report.statistics.dsr,
      pbo: report.statistics.pbo,
      netReturn: report.selected.totalReturn,
      maxDrawdown: report.selected.maxDrawdown,
      annualReturn: report.selected.annualReturn,
      trials: report.statistics.trials,
      legs: report.statistics.legs,
      manufacturedShare: report.manufacturing.manufacturedShare,
    },
    outcome: "accepted",
    reason: report.gates[0]?.status === "passed" ? "gate 01 passed" : "gate 01 failed",
  });

  return { report, trial, trialCount: detail.trialCount + 1 };
}

export async function recordExperimentGate(
  db: Db,
  input: Parameters<typeof recordGate>[1],
): Promise<GateRecord> {
  const experiment = await getExperiment(db, input.experimentId);
  if (!experiment) throw notFound(`Unknown experiment "${input.experimentId}"`);
  return recordGate(db, input);
}
