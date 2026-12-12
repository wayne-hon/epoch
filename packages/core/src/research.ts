import { z } from "zod";

/**
 * Research-domain contracts.
 *
 * A research record is immutable evidence: hypotheses are declared *before* the
 * experiment, every trial — including failed and aborted ones — is registered,
 * and promotion through the gates leaves an audit trail. The number of trials
 * per experiment is therefore an honest count, which is what the deflated
 * Sharpe ratio (DSR) and probability-of-backtest-overfitting (PBO) math depends
 * on. Get this ledger wrong and every downstream statistic is a lie.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });
const IsoDateSchema = z.iso.date();

/* -------------------------------------------------------------------------- */
/* Hypothesis                                                                  */
/* -------------------------------------------------------------------------- */

export const HypothesisStatusSchema = z.enum(["draft", "approved", "rejected", "archived"]);
export type HypothesisStatus = z.infer<typeof HypothesisStatusSchema>;

export const HypothesisSchema = z.object({
  id: z.uuid(),
  /** Short human label, e.g. "Low-volatility premium in A-share large caps". */
  title: z.string().min(1).max(200),
  /** The falsifiable economic statement, not the strategy implementation. */
  economicClaim: z.string().min(1),
  /** What we explain: a return, a spread, a volatility measure, … */
  dependentVariable: z.string().min(1),
  /** Candidate explanatory signals, declared up front. */
  predictors: z.array(z.string().min(1)).min(1),
  /** In-sample window start (YYYY-MM-DD). */
  sampleFrom: IsoDateSchema,
  /** In-sample window end (YYYY-MM-DD). */
  sampleTo: IsoDateSchema,
  /** The statement that would refute the claim. */
  nullHypothesis: z.string().min(1),
  /** Why the effect should exist, in economic terms. */
  economicStory: z.string().min(1),
  status: HypothesisStatusSchema,
  /** Author user id, null for anonymous/system-generated hypotheses. */
  authorId: z.string().min(1).nullable(),
  createdAt: IsoDateTimeSchema,
});
export type Hypothesis = z.infer<typeof HypothesisSchema>;

export const CreateHypothesisInputSchema = z.object({
  title: z.string().min(1).max(200),
  economicClaim: z.string().min(1),
  dependentVariable: z.string().min(1),
  predictors: z.array(z.string().min(1)).min(1),
  sampleFrom: IsoDateSchema,
  sampleTo: IsoDateSchema,
  nullHypothesis: z.string().min(1),
  economicStory: z.string().min(1),
  status: HypothesisStatusSchema.default("draft"),
  authorId: z.string().min(1).nullable().default(null),
});
export type CreateHypothesisInput = z.input<typeof CreateHypothesisInputSchema>;

/* -------------------------------------------------------------------------- */
/* Experiment                                                                  */
/* -------------------------------------------------------------------------- */

export const ExperimentStatusSchema = z.enum(["draft", "validated", "rejected", "paper", "live"]);
export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;

/** Frozen strategy parameters that define *one* implementation attempt. */
export const StrategySpecSchema = z.object({
  kind: z.string().min(1),
  /** Instrument the experiment trades; required so validation is reproducible. */
  symbol: z.string().min(1),
  interval: z.enum(["1h", "1d", "1w", "1M"]).default("1d"),
  fast: z.number().int().positive(),
  slow: z.number().int().positive(),
  market: z.string().min(1),
  lotSize: z.number().int().positive().default(1),
  /** Daily price limit as a ratio (0.1 = ±10%), null when unlimited. */
  priceLimitPct: z.number().nonnegative().nullable().default(null),
});
export type StrategySpec = z.infer<typeof StrategySpecSchema>;

/** Purged/embargoed walk-forward split description. */
export const SplitConfigSchema = z.object({
  folds: z.number().int().positive(),
  /** Embargo length in bars between train and test folds. */
  embargo: z.number().int().nonnegative(),
  /** Forecast horizon in bars. */
  horizon: z.number().int().positive(),
});
export type SplitConfig = z.infer<typeof SplitConfigSchema>;

/** Assumptions used to translate signals into net returns. */
export const CostModelSchema = z.object({
  feeBps: z.number().nonnegative(),
  slippageBps: z.number().nonnegative(),
  marketImpactBps: z.number().nonnegative().default(0),
  borrowBps: z.number().nonnegative().default(0),
});
export type CostModel = z.infer<typeof CostModelSchema>;

export const ExperimentSchema = z.object({
  id: z.uuid(),
  hypothesisId: z.uuid(),
  strategySpec: StrategySpecSchema,
  splitConfig: SplitConfigSchema,
  costModel: CostModelSchema,
  status: ExperimentStatusSchema,
  /** Honest number of registered trials; incremented by every appendTrial. */
  trials: z.number().int().nonnegative(),
  createdAt: IsoDateTimeSchema,
});
export type Experiment = z.infer<typeof ExperimentSchema>;

export const CreateExperimentInputSchema = z.object({
  hypothesisId: z.uuid(),
  strategySpec: StrategySpecSchema,
  splitConfig: SplitConfigSchema,
  costModel: CostModelSchema,
  status: ExperimentStatusSchema.default("draft"),
});
export type CreateExperimentInput = z.input<typeof CreateExperimentInputSchema>;

/* -------------------------------------------------------------------------- */
/* Trial                                                                       */
/* -------------------------------------------------------------------------- */

export const TrialOutcomeSchema = z.enum(["accepted", "rejected", "aborted"]);
export type TrialOutcome = z.infer<typeof TrialOutcomeSchema>;

/** Free-form (but JSON-serialisable) parameter set for one trial. */
export const TrialParamsSchema = z.record(z.string(), z.unknown());
export type TrialParams = z.infer<typeof TrialParamsSchema>;

export const TrialMetricsSchema = z.object({
  /** Annualised Sharpe ratio of the net-return series. */
  sharpe: z.number(),
  /** Deflated Sharpe ratio — needs the honest trial count to be meaningful. */
  dsr: z.number(),
  /** Probability of backtest overfitting. */
  pbo: z.number(),
  netReturn: z.number(),
  maxDrawdown: z.number(),
  /** Optional extras recorded by the validation engine. */
  annualReturn: z.number().optional(),
  trials: z.number().int().nonnegative().optional(),
  legs: z.number().int().positive().optional(),
  manufacturedShare: z.number().optional(),
});
export type TrialMetrics = z.infer<typeof TrialMetricsSchema>;

export const TrialSchema = z.object({
  id: z.uuid(),
  experimentId: z.uuid(),
  /** 1-based, densely increasing per experiment; enforced by a unique index. */
  seq: z.number().int().positive(),
  params: TrialParamsSchema,
  metrics: TrialMetricsSchema,
  outcome: TrialOutcomeSchema,
  /** Why a trial was rejected or aborted; null for accepted runs. */
  reason: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type Trial = z.infer<typeof TrialSchema>;

export const CreateTrialInputSchema = z.object({
  params: TrialParamsSchema,
  metrics: TrialMetricsSchema,
  outcome: TrialOutcomeSchema,
  reason: z.string().nullable().default(null),
});
export type CreateTrialInput = z.input<typeof CreateTrialInputSchema>;

/* -------------------------------------------------------------------------- */
/* Gate record                                                                 */
/* -------------------------------------------------------------------------- */

export const GateCodeSchema = z.enum(["code", "paper", "small_capital"]);
export type GateCode = z.infer<typeof GateCodeSchema>;

export const GateStatusSchema = z.enum(["passed", "failed", "pending"]);
export type GateStatus = z.infer<typeof GateStatusSchema>;

export const GateCheckSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  detail: z.string().nullable().default(null),
});
export type GateCheck = z.infer<typeof GateCheckSchema>;

export const GateRecordSchema = z.object({
  id: z.uuid(),
  experimentId: z.uuid(),
  gate: GateCodeSchema,
  status: GateStatusSchema,
  checks: z.array(GateCheckSchema),
  /** Who signed the gate decision; null while pending. */
  decidedBy: z.string().min(1).nullable(),
  decidedAt: IsoDateTimeSchema.nullable(),
  note: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type GateRecord = z.infer<typeof GateRecordSchema>;

export const CreateGateRecordInputSchema = z.object({
  experimentId: z.uuid(),
  gate: GateCodeSchema,
  status: GateStatusSchema.default("pending"),
  checks: z.array(GateCheckSchema).default([]),
  decidedBy: z.string().min(1).nullable().default(null),
  decidedAt: IsoDateTimeSchema.nullable().default(null),
  note: z.string().nullable().default(null),
});
export type CreateGateRecordInput = z.input<typeof CreateGateRecordInputSchema>;
