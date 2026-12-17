import type { Trial } from "@epoch/core";
import {
  type AuditLogEntry,
  appendAudit,
  type Db,
  type ExperimentRegistryEntry,
  getExperiment,
  registerExperiment,
} from "@epoch/db";
import type { ValidationReport } from "@epoch/quant";
import { notFound } from "../lib/errors";
import type { ValidationRequest } from "./validation";

/**
 * The single registration point for validation evidence.
 *
 * Both surfaces that can run the validation engine funnel their books through
 * {@link registerValidationEvidence} so a run has exactly one content address
 * whether a human pressed "validate" over HTTP or the agent called
 * `run_validation`:
 *
 * - `POST /api/v1/research/experiments/{id}/validate` → {@link recordValidationEvidence}
 *   (registration + the `experiment.validate` audit entry; its response body is
 *   unchanged).
 * - agent tool `run_validation` with an `experimentId` → {@link registerValidationEvidence}
 *   (registration only; the tool writes its own `agent.validation` audit with the
 *   returned `registryId`).
 *
 * The configuration hashed here is exactly what the engine consumed: the
 * effective symbol / fast / slow grids / folds / capital / calibration after the
 * request overrides are applied, plus the data cut-off (`report.window.to`, the
 * latest bar date in the validation window) and the report's `dataQuality`
 * declaration (`source` / `pointInTime` / `delayMinutes` / `asOf`). Freezing the
 * data-quality block means a PIT and a non-PIT run of the same parameters are
 * different content addresses instead of a false duplicate. That makes the
 * triple checkable later: same config + same data + same seed ⇒ same run.
 */

/** Everything the validation surfaces know after a successful run. */
export interface ValidationEvidenceInput {
  experimentId: string;
  /** The persisted trial (the run's degree of freedom). */
  trial: Trial;
  /** The validation report; only history/metric fields are read here. */
  report: ValidationReport;
  /** The request overrides the caller sent (empty for spec defaults). */
  overrides: Partial<ValidationRequest>;
  /**
   * Engine/code version: `BUILD_ID` (CI build number / git sha) when injected,
   * else `APP_VERSION`, else the API package version. Resolved once at boot in
   * `env.ts` (`resolveCodeVersion`) and carried on the app config.
   */
  codeVersion: string;
}

/** The registered run plus whether this call inserted it (`false` = deduplicated). */
export interface ValidationEvidenceResult {
  entry: ExperimentRegistryEntry;
  created: boolean;
}

/** {@link ValidationEvidenceInput} plus the attribution the HTTP audit needs. */
export interface RecordValidationEvidenceInput extends ValidationEvidenceInput {
  /** Signed-in actor, or null for a system/automation run. */
  actorId: string | null;
  /** Request id of the causing HTTP call. */
  requestId: string;
}

export interface RecordValidationEvidenceResult extends ValidationEvidenceResult {
  /** The audit entry for `experiment.validate`. */
  audit: AuditLogEntry;
}

/**
 * Registers one successful validation as a content-addressed registry entry.
 *
 * This is the shared entry point (HTTP validate and the agent tool both call
 * it). The registry triple `(configHash, dataAsOf, seed)` is unique, so
 * re-registering the same inputs returns the original entry with
 * `created: false`; the runId minted here is always `trial:<trial.id>` so a
 * registry row points back at the degree of freedom that produced it. A
 * duplicate registration keeps the *original* row (and its runId): the content
 * address wins, exactly like an external runner re-posting a run.
 */
export async function registerValidationEvidence(
  db: Db,
  input: ValidationEvidenceInput,
): Promise<ValidationEvidenceResult> {
  const experiment = await getExperiment(db, input.experimentId);
  if (!experiment) throw notFound(`Unknown experiment "${input.experimentId}"`);

  const spec = experiment.strategySpec;
  const symbol = input.overrides.symbol ?? spec.symbol;
  const fastPeriods = input.overrides.fastPeriods ?? [spec.fast];
  const slowPeriods = input.overrides.slowPeriods ?? [spec.slow];
  const folds = input.overrides.folds ?? experiment.splitConfig.folds;
  const capital = input.overrides.capital ?? 1_000_000;
  const calibrate = input.overrides.calibrate ?? true;
  // Latest bar date the run could see; the engine normalises it to YYYY-MM-DD.
  const dataAsOf = input.report.window.to;

  const config = {
    engine: "walk_forward",
    executionVersion: 2,
    symbol,
    fastPeriods,
    slowPeriods,
    folds,
    capital,
    calibrate,
    dataAsOf,
    /**
     * Freeze *how trustworthy the data was* next to *what the run was*: two runs
     * with identical parameters on PIT and non-PIT bars are not the same
     * evidence, and the registry hash must not conflate them. Old entries simply
     * have no `dataQuality` key — the JSON column stays backward compatible.
     */
    dataQuality: {
      source: input.report.dataQuality.source,
      pointInTime: input.report.dataQuality.pointInTime,
      delayMinutes: input.report.dataQuality.delayMinutes,
      asOf: input.report.dataQuality.asOf,
    },
  };

  return registerExperiment(db, {
    runId: `trial:${input.trial.id}`,
    hypothesisId: experiment.hypothesisId,
    experimentId: experiment.id,
    codeVersion: input.codeVersion,
    dataAsOf,
    universeSnapshot: {
      symbols: [symbol],
      market: spec.market,
      interval: spec.interval,
      lotSize: spec.lotSize,
      priceLimitPct: spec.priceLimitPct,
    },
    // Deterministic engines use seed 0 on every surface; the triple's third leg
    // is still part of the contract for future stochastic engines.
    seed: 0,
    config,
  });
}

/**
 * HTTP validate wiring: registers the run and records `experiment.validate`.
 *
 * The audit entry is written even when the registry deduplicates: each
 * validation is a distinct attempt (it consumed a trial), even if it re-used a
 * previously registered content address. This keeps the route's response,
 * idempotency and audit behaviour exactly as before the extraction.
 */
export async function recordValidationEvidence(
  db: Db,
  input: RecordValidationEvidenceInput,
): Promise<RecordValidationEvidenceResult> {
  const { entry, created } = await registerValidationEvidence(db, input);

  const audit = await appendAudit(db, {
    actorId: input.actorId,
    action: "experiment.validate",
    entity: "experiment",
    entityId: input.experimentId,
    requestId: input.requestId,
    payload: {
      trialId: input.trial.id,
      trialSeq: input.trial.seq,
      runId: entry.runId,
      configHash: entry.configHash,
      dataAsOf: entry.dataAsOf,
      window: input.report.window,
      sharpe: input.report.selected.sharpe,
      dsr: input.report.statistics.dsr,
      pbo: input.report.statistics.pbo,
      trials: input.report.statistics.trials,
    },
  });

  return { entry, created, audit };
}
