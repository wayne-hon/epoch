import { z } from "zod";

/**
 * Multi-agent team-run contracts.
 *
 * A team run is an adversarial research pipeline (proposer → hypothesis gate →
 * implementer → critic → replicator → factChecker → portfolioManager → final
 * gate) whose entire result is plain JSON: every artifact that crosses a role
 * boundary is validated, and the run ends with a fail-closed verdict
 * (`pass` / `reject` / `no_trade`).
 *
 * These schemas are the persistence-facing mirror of the orchestrator's
 * `TeamRunResult` (`apps/api/src/agent/team/types.ts`): the database stores the
 * full result document as `jsonb`, so the audited evidence survives the process
 * that produced it. The adjudication fields (`factCheck`, `portfolio`,
 * `dissent`) are optional here so documents written by the earlier four-role
 * pipeline still parse, while a current result writes them without any lossy
 * re-mapping.
 *
 * Names are `Team`-prefixed because `@epoch/core` already exports the research
 * `StrategySpec`; re-using that name here would silently mean two different
 * things in the same barrel.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/* -------------------------------------------------------------------------- */
/* Run outcome                                                                 */
/* -------------------------------------------------------------------------- */

/** Terminal state of the orchestration itself, not of the trading idea. */
export const TeamRunStatusSchema = z.enum(["completed", "halted", "failed"]);
export type TeamRunStatus = z.infer<typeof TeamRunStatusSchema>;

/** Fail-closed investment verdict; `no_trade` is a real answer, not an error. */
export const TeamVerdictSchema = z.enum(["pass", "reject", "no_trade"]);
export type TeamVerdict = z.infer<typeof TeamVerdictSchema>;

/**
 * The four persisted role stages plus the two human gates and the aggregation
 * step.
 *
 * The later evidence-review roles (`factChecker`, `portfolioManager`) are part
 * of the evidence-aggregation phase: a failure in one of them is reported under
 * `aggregation` (with the role named in the run's `reason`), so the persisted
 * stage enum stays backward compatible.
 */
export const TeamStageSchema = z.enum([
  "proposer",
  "implementer",
  "critic",
  "replicator",
  "hypothesis_gate",
  "final_gate",
  "aggregation",
]);
export type TeamStage = z.infer<typeof TeamStageSchema>;

/* -------------------------------------------------------------------------- */
/* Role artifacts                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The proposer's only allowed output: one falsifiable hypothesis.
 *
 * Deliberately no strategy, parameter grid or trade instruction — the proposer
 * may not read prices or write code.
 */
export const TeamHypothesisSpecSchema = z.object({
  id: z.string().min(1).optional(),
  economicClaim: z.string().min(1).max(2_000),
  dependentVariable: z.string().min(1),
  predictors: z.array(z.string().min(1)).min(1).max(20),
  sample: z.object({
    universe: z.string().min(1),
    start: z.string().min(1),
    end: z.string().min(1),
    frequency: z.enum(["1h", "1d", "1w"]).default("1d"),
  }),
  nullHypothesis: z.string().min(1),
  falsificationTest: z.string().min(1).optional(),
});
export type TeamHypothesisSpec = z.infer<typeof TeamHypothesisSpecSchema>;

/** The implementer's proposal: rules over the frozen contract, no results. */
export const TeamStrategySpecSchema = z.object({
  name: z.string().min(1),
  hypothesisId: z.string().min(1).optional(),
  thesis: z.string().min(1).max(2_000),
  entryRules: z.array(z.string().min(1)).min(1),
  exitRules: z.array(z.string().min(1)).min(1),
  parameters: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).default({}),
  dataContractId: z.string().min(1),
  riskControls: z.array(z.string().min(1)).default([]),
});
export type TeamStrategySpec = z.infer<typeof TeamStrategySpecSchema>;

export const TeamFindingCategorySchema = z.enum([
  "lookahead",
  "overfitting",
  "cost",
  "capacity",
  "regime",
  "data",
]);
export type TeamFindingCategory = z.infer<typeof TeamFindingCategorySchema>;

export const TeamFindingSeveritySchema = z.enum(["low", "medium", "high"]);
export type TeamFindingSeverity = z.infer<typeof TeamFindingSeveritySchema>;

/** The critic is read-only: it can only report findings. */
export const TeamFindingSchema = z.object({
  category: TeamFindingCategorySchema,
  severity: TeamFindingSeveritySchema,
  statement: z.string().min(1).max(1_000),
  evidence: z.string().min(1).max(2_000),
});
export type TeamFinding = z.infer<typeof TeamFindingSchema>;

/** A rebuttal by category: the replicator never sees the critic's report. */
export const TeamRefutationSchema = z.object({
  category: TeamFindingCategorySchema,
  reason: z.string().min(1),
});
export type TeamRefutation = z.infer<typeof TeamRefutationSchema>;

export const TeamRoundTripSchema = z.object({
  bars: z.number().int().nonnegative().optional(),
  trades: z.number().int().nonnegative(),
  sharpe: z.number().nullable(),
  totalReturn: z.number().nullable().optional(),
  notes: z.string().default(""),
});
export type TeamRoundTrip = z.infer<typeof TeamRoundTripSchema>;

/** The replicator's independent reproduction. */
export const TeamReplicationSchema = z.object({
  roundTripResult: TeamRoundTripSchema,
  reproduced: z.boolean(),
  consistentWithImplementer: z.boolean(),
  evidenceSufficient: z.boolean(),
  refutations: z.array(TeamRefutationSchema).default([]),
});
export type TeamReplication = z.infer<typeof TeamReplicationSchema>;

/**
 * The fact-checker's evidence adjudication.
 *
 * `verified === true` is only legitimate when every material claim traces to
 * supplied evidence; the orchestrator's schema refuses a `verified` result that
 * also lists missing evidence, so a guess cannot be reported as verified.
 */
export const TeamFactCheckSchema = z.object({
  verified: z.boolean(),
  issues: z.array(z.string()).default([]),
  missingEvidence: z.array(z.string()).default([]),
});
export type TeamFactCheck = z.infer<typeof TeamFactCheckSchema>;

/** The portfolio manager's construction decision (omit `weight` when unknown). */
export const TeamPortfolioDecisionSchema = z.object({
  decision: z.enum(["include", "park", "reject"]),
  weight: z.number().min(0).max(1).optional(),
  rationale: z.string().min(1),
  riskFlags: z.array(z.string()).default([]),
});
export type TeamPortfolioDecision = z.infer<typeof TeamPortfolioDecisionSchema>;

/**
 * A recorded minority opinion.
 *
 * Written when one of the adjudicating roles (`critic`, `factChecker`,
 * `portfolioManager`) reached a different verdict than the team's aggregated
 * one. It is audit evidence, never a second vote: the final verdict is unchanged.
 */
export const TeamDissentSchema = z.object({
  role: z.enum(["critic", "factChecker", "portfolioManager"]),
  verdict: TeamVerdictSchema,
  reason: z.string().min(1),
});
export type TeamDissent = z.infer<typeof TeamDissentSchema>;

/** One human-gate decision, appended in order. */
export const TeamGateOutcomeSchema = z.object({
  gate: z.enum(["hypothesis", "final"]),
  approved: z.boolean(),
  reason: z.string(),
});
export type TeamGateOutcome = z.infer<typeof TeamGateOutcomeSchema>;

/* -------------------------------------------------------------------------- */
/* Full run result                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The complete `TeamRunResult` document stored in `team_runs.result`.
 *
 * Everything needed to audit the verdict is here: the hypothesis that was
 * proposed, the strategy that was implemented, the critic's findings, the
 * independent replication, and the human-gate decisions.
 */
export const TeamRunResultSchema = z.object({
  runId: z.string().min(1),
  status: TeamRunStatusSchema,
  verdict: TeamVerdictSchema,
  /** Human-readable explanation; a `no_trade` reason always says so explicitly. */
  reason: z.string(),
  /** Stage that produced the result (the failing/halting stage when applicable). */
  stage: TeamStageSchema,
  hypothesis: TeamHypothesisSpecSchema.nullable(),
  strategy: TeamStrategySpecSchema.nullable(),
  findings: z.array(TeamFindingSchema),
  replication: TeamReplicationSchema.nullable(),
  /**
   * New in the six-role pipeline: the evidence adjudication and the portfolio
   * decision. Optional so rows written by the four-role pipeline still parse
   * (and still append gates); every run written now sets both.
   */
  factCheck: TeamFactCheckSchema.nullable().optional(),
  portfolio: TeamPortfolioDecisionSchema.nullable().optional(),
  /**
   * Recorded minority opinions. Optional for the same backward-compatibility
   * reason: a pre-dissent row parses, it simply has no minority record.
   */
  dissent: z.array(TeamDissentSchema).optional(),
  gates: z.array(TeamGateOutcomeSchema),
  /** Number of role invocations attempted, including a failed one. */
  roleCalls: z.number().int().nonnegative(),
});
export type TeamRunResult = z.infer<typeof TeamRunResultSchema>;

/* -------------------------------------------------------------------------- */
/* Persisted run                                                               */
/* -------------------------------------------------------------------------- */

/**
 * A persisted team run.
 *
 * The top-level `status`, `verdict` and `stage` columns duplicate fields of
 * `result` on purpose: they are there for cheap indexing/listing without
 * parsing `jsonb`. The repository always derives them from the parsed result,
 * so the denormalised columns cannot drift from the stored document.
 */
export const TeamRunSchema = z.object({
  id: z.uuid(),
  runId: z.string().min(1),
  /** Research hypothesis the run refines; null for exploratory runs. */
  hypothesisId: z.uuid().nullable(),
  /**
   * Owner of the run: the signed-in user that launched it.
   *
   * Nullable only for rows written before ownership existed (and for runs
   * produced by an unauthenticated system job); a null-owned run is not visible
   * through an owner-filtered read, which is what keeps the filter honest.
   */
  userId: z.string().min(1).nullable(),
  question: z.string().min(1),
  status: TeamRunStatusSchema,
  verdict: TeamVerdictSchema,
  stage: TeamStageSchema,
  result: TeamRunResultSchema,
  createdAt: IsoDateTimeSchema,
});
export type TeamRun = z.infer<typeof TeamRunSchema>;

/**
 * Input for `createTeamRun`.
 *
 * Only the question, the optional hypothesis id and the result are required:
 * `runId`, `status`, `verdict` and `stage` are read back out of the validated
 * result document, which removes the possibility of storing a run whose
 * queryable columns disagree with its audited payload.
 *
 * `userId` is the owner recorded on the row. It is optional so that historical
 * callers keep compiling, but the API layer should always pass the signed-in
 * user: an ownerless run cannot be found through an owner-filtered read.
 */
export const CreateTeamRunInputSchema = z.object({
  question: z.string().min(1),
  hypothesisId: z.uuid().nullable().default(null),
  userId: z.string().min(1).nullable().default(null),
  result: TeamRunResultSchema,
});
export type CreateTeamRunInput = z.input<typeof CreateTeamRunInputSchema>;
/** Parsed input: defaults materialised, safe to write. */
export type CreateTeamRun = z.output<typeof CreateTeamRunInputSchema>;
