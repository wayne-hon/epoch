import type { JsonObject, JsonValue } from "@epoch/agent";
import { z } from "zod";
import type { AgentTask } from "../router";

/**
 * Contracts for the multi-agent research team.
 *
 * The team is built from six isolated roles: four research stages
 * (proposer, implementer, critic, replicator) plus two evidence-review stages
 * (factChecker, portfolioManager). Every artifact that crosses a role boundary
 * is plain JSON validated by the schemas below: no transcript, tool state or
 * model instance is ever shared between roles.
 */

export const ROLE_NAMES = [
  "proposer",
  "implementer",
  "critic",
  "replicator",
  "factChecker",
  "portfolioManager",
] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/**
 * Persisted pipeline stages.
 *
 * `factChecker` and `portfolioManager` are evidence-review roles inside the
 * aggregation phase: their outputs are validated like any role output, but an
 * invalid output is reported as an `aggregation` failure (the role is named in
 * the run's reason). Keeping the persisted stage set stable means historical
 * `team_runs.result` documents stay valid.
 */
export type TeamStage =
  | "proposer"
  | "implementer"
  | "critic"
  | "replicator"
  | "hypothesis_gate"
  | "final_gate"
  | "aggregation";

/**
 * A frozen data contract. The team never invents a universe: the caller freezes
 * the dataset (symbol, interval, fields, window) before the pipeline starts and
 * every role receives the same immutable contract.
 */
export const FrozenDataContractSchema = z.object({
  id: z.string().min(1).describe("Stable identifier of the frozen dataset"),
  symbol: z.string().min(1),
  interval: z.enum(["1h", "1d", "1w"]),
  fields: z.array(z.enum(["open", "high", "low", "close", "volume", "amount"])).min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  adjustment: z.enum(["none", "qfq", "hfq"]).default("none"),
  frozen: z.literal(true).describe("Marks the contract as immutable for the run"),
});

export type FrozenDataContract = z.infer<typeof FrozenDataContractSchema>;

/**
 * The proposer's only allowed output: one falsifiable hypothesis.
 *
 * There is deliberately no strategy, parameter grid or trade instruction here:
 * the proposer is forbidden from reading prices or writing code.
 */
export const HypothesisSpecSchema = z.object({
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

export type HypothesisSpec = z.infer<typeof HypothesisSpecSchema>;

/** The implementer's proposal: rules over the frozen contract, no results. */
export const StrategySpecSchema = z.object({
  name: z.string().min(1),
  hypothesisId: z.string().min(1).optional(),
  thesis: z.string().min(1).max(2_000),
  entryRules: z.array(z.string().min(1)).min(1),
  exitRules: z.array(z.string().min(1)).min(1),
  parameters: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).default({}),
  dataContractId: z.string().min(1),
  riskControls: z.array(z.string().min(1)).default([]),
});

export type StrategySpec = z.infer<typeof StrategySpecSchema>;

export const FINDING_CATEGORIES = [
  "lookahead",
  "overfitting",
  "cost",
  "capacity",
  "regime",
  "data",
] as const;
export const FindingCategorySchema = z.enum(FINDING_CATEGORIES);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const FindingSeveritySchema = z.enum(["low", "medium", "high"]);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

/** The critic is read-only: it can only report findings. */
export const FindingSchema = z.object({
  category: FindingCategorySchema,
  severity: FindingSeveritySchema,
  statement: z.string().min(1).max(1_000),
  evidence: z.string().min(1).max(2_000),
});

export type Finding = z.infer<typeof FindingSchema>;

/**
 * The replicator's independent reproduction.
 *
 * The replicator only sees the hypothesis and the frozen data contract. The
 * `RoleRunner` is responsible for executing the independent reproduction and
 * for comparing it with the reference implementation; it must not hand the
 * reference implementation's code or the critic's findings to the model.
 *
 * `refutations` rebuts findings by category, because the replicator never sees
 * the critic's report: e.g. a `cost` refutation says the independent run still
 * clears costs.
 */
export const ReplicationResultSchema = z.object({
  roundTripResult: z.object({
    bars: z.number().int().nonnegative().optional(),
    trades: z.number().int().nonnegative(),
    sharpe: z.number().nullable(),
    totalReturn: z.number().nullable().optional(),
    notes: z.string().default(""),
  }),
  reproduced: z.boolean(),
  consistentWithImplementer: z.boolean(),
  evidenceSufficient: z.boolean(),
  refutations: z
    .array(
      z.object({
        category: FindingCategorySchema,
        reason: z.string().min(1),
      }),
    )
    .default([]),
});

export type ReplicationResult = z.infer<typeof ReplicationResultSchema>;

/**
 * The fact-checker's only allowed output: evidence adjudication.
 *
 * It receives the proposer's hypothesis, the implementer's strategy over the
 * frozen data contract and the replicator's result, and decides whether the
 * material claims are traceable. There is deliberately no verdict or vote here:
 * it may only confirm or deny that evidence exists.
 *
 * Fail-closed invariant: a `verified` result that also lists missing evidence is
 * self-contradictory and is rejected by the schema, so "guessed" approval cannot
 * pass schema validation.
 */
export const FactCheckResultSchema = z
  .object({
    verified: z
      .boolean()
      .describe("true only when every material claim traces to the supplied evidence"),
    issues: z.array(z.string().min(1)).max(50).default([]),
    missingEvidence: z.array(z.string().min(1)).max(50).default([]),
  })
  .refine((value) => !(value.verified && value.missingEvidence.length > 0), {
    message: "factChecker cannot report verified=true while listing missing evidence",
  });

export type FactCheckResult = z.infer<typeof FactCheckResultSchema>;

/**
 * The portfolio manager's only allowed output: portfolio construction and risk.
 *
 * It receives a verified strategy summary plus the current portfolio (or `null`
 * when this run has no portfolio data). It must not invent a weight: when there
 * is no portfolio/position-sizing evidence, `weight` is omitted.
 */
export const PortfolioDecisionSchema = z.object({
  decision: z.enum(["include", "park", "reject"]),
  /** Target share of NAV, 0..1. Omit it when there is no portfolio evidence. */
  weight: z.number().min(0).max(1).optional(),
  rationale: z.string().min(1).max(2_000),
  riskFlags: z.array(z.string().min(1)).max(50).default([]),
});

export type PortfolioDecision = z.infer<typeof PortfolioDecisionSchema>;

/**
 * The current book handed to the `portfolioManager`.
 *
 * Deliberately a *summary* — `asOf`, NAV and positions — rather than the stored
 * snapshot row: the role needs the state of the book, never snapshot ids,
 * provenance notes or write timestamps. `null` means "no portfolio data" and the
 * role must not invent a weight.
 */
export const ExistingPortfolioSchema = z.object({
  /** Trading day the book describes (`YYYY-MM-DD`). */
  asOf: z.string().min(1),
  /** Total net asset value (cash + positions value), in account currency. */
  nav: z.number().nonnegative(),
  positions: z
    .array(
      z.object({
        symbol: z.string().min(1),
        /** Target share of NAV, 0..1 (0.05 = 5%). */
        weight: z.number().min(0).max(1),
        shares: z.number().positive().optional(),
        marketValue: z.number().nonnegative().optional(),
      }),
    )
    .default([]),
});

export type ExistingPortfolio = z.infer<typeof ExistingPortfolioSchema>;

/** Roles whose minority opinion is recorded; they adjudicate, they do not vote. */
export const DISSENT_ROLES = ["critic", "factChecker", "portfolioManager"] as const;
export type DissentRole = (typeof DISSENT_ROLES)[number];

/**
 * A recorded minority opinion: one role's stance when the team's aggregated
 * verdict differs from it. Recorded for auditability only — it never changes the
 * final verdict, and the final human gate stays the authority.
 */
export interface DissentEntry {
  role: DissentRole;
  verdict: TeamVerdict;
  reason: string;
}

/**
 * Isolated context handed to one role.
 *
 * `input` is freshly built JSON for that role: no `messages` array, no shared
 * object references, no previous role's output that the role is not allowed to
 * see. The prompt is a separate instruction string.
 */
export interface RoleContext {
  role: RoleName;
  input: JsonObject;
}

/**
 * Token spend of one role call, measured by the runner after the call.
 *
 * The audit callback (`RoleCallAudit`) answers "which model/tier did this role
 * resolve to" *before* the call; this record answers "what did it cost" after
 * it. Both are kept: routing is a decision, spend is an outcome, and the usage
 * ledger records the outcome with the model that produced it.
 */
export interface RoleCallUsage {
  role: RoleName;
  /** Router task this role maps to (`reason` / `critique`). */
  task: AgentTask;
  /** Model id the role actually ran with (routing may differ from the default). */
  model: string;
  /** Tokens charged: provider-reported usage when available, an estimate otherwise. */
  tokens: number;
  /** True when `tokens` is a character estimate rather than provider usage. */
  estimated: boolean;
}

/**
 * Observes the spend of one role call.
 *
 * Invoked after the role's agent finished (or failed), before the runner returns
 * or rethrows, so a failed call that still consumed tokens is attributable. The
 * result may be a Promise and is awaited, which lets a database sink complete
 * before the run continues; an observer must never fail the role call (the
 * orchestrator wraps it so accounting errors cannot abort research).
 */
export type RoleUsageObserver = (usage: RoleCallUsage) => void | Promise<void>;

/**
 * Injected LLM boundary.
 *
 * The orchestrator never imports a model provider. A production runner creates
 * a brand new agent (fresh messages) per call; tests pass a fake runner that
 * returns scripted JSON. Returning a JSON string is also accepted, which lets a
 * model answer with a fenced code block.
 *
 * The optional fourth argument is the per-call usage observer supplied by the
 * orchestrator; fakes that ignore it keep working unchanged.
 */
export type RoleRunner = (
  role: RoleName,
  prompt: string,
  context: RoleContext,
  onUsage?: RoleUsageObserver,
  signal?: AbortSignal,
) => Promise<unknown>;

/** Human gates. A gate must explicitly approve; everything else denies. */
export interface HypothesisGateRequest {
  gate: "hypothesis";
  runId: string;
  hypothesis: HypothesisSpec;
}

export interface FinalGateRequest {
  gate: "final";
  runId: string;
  verdict: TeamVerdict;
  reason: string;
  hypothesis: HypothesisSpec;
  strategy: StrategySpec;
  findings: readonly Finding[];
  replication: ReplicationResult;
  /** Evidence adjudication; null when the pipeline did not reach it. */
  factCheck: FactCheckResult | null;
  /** Portfolio decision; null when the pipeline did not reach it. */
  portfolio: PortfolioDecision | null;
  /** Minority opinions to surface to the human approver. */
  dissent: readonly DissentEntry[];
}

export type GateRequest = HypothesisGateRequest | FinalGateRequest;

export interface GateDecision {
  approved: boolean;
  reason?: string;
}

export type GateCallback = (request: GateRequest) => GateDecision | Promise<GateDecision>;

/**
 * Safe default: without an explicit human callback the pipeline refuses to
 * continue. Human oversight is a hard dependency, not an optional extra.
 */
export const denyAllGate: GateCallback = (request) => ({
  approved: false,
  reason: `No human gate configured for "${request.gate}"; failing closed.`,
});

/** Evidence/verdict aggregation is fail-closed as well: doubt means no trade. */
export type TeamVerdict = "pass" | "reject" | "no_trade";

export type TeamRunStatus = "completed" | "halted" | "failed";

export interface GateOutcome {
  gate: "hypothesis" | "final";
  approved: boolean;
  reason: string;
}

export interface TeamRunRequest {
  /** The research question handed to the proposer. */
  question: string;
  /**
   * Optional id of an existing research hypothesis the run refines. It is
   * passed to the proposer as metadata; results are not persisted this round.
   */
  hypothesisId?: string;
  /**
   * Optional execution/validation output produced outside the team (for
   * example a `run_validation` report). The critic may audit these results;
   * the proposer, implementer and replicator never see them.
   */
  implementationResult?: JsonValue;
  /**
   * Current portfolio for the portfolioManager stage. When supplied it is
   * validated and used as-is; when omitted the orchestrator asks its injected
   * `portfolioProvider` (the API wires the latest stored snapshot).
   */
  portfolio?: ExistingPortfolio;
  /**
   * Id of a stored portfolio snapshot this run should use. The provider resolves
   * it (the default provider queries the store); it is ignored when `portfolio`
   * is supplied explicitly.
   */
  portfolioSnapshotId?: string;
}

/**
 * Resolves the portfolio for one run.
 *
 * The orchestrator never imports the database: the API layer injects a provider
 * that reads the latest stored snapshot (or the one named by
 * `portfolioSnapshotId`), while tests inject a fake. Returning `null` is a valid
 * answer and means "no portfolio data" — never "use an empty book".
 */
export type PortfolioProvider = (
  request: TeamRunRequest,
) => Promise<ExistingPortfolio | null> | ExistingPortfolio | null;

export interface TeamRunResult {
  runId: string;
  status: TeamRunStatus;
  verdict: TeamVerdict;
  /** Human-readable explanation; a `no_trade` reason always says so explicitly. */
  reason: string;
  /** Stage that produced the current result (the failing/halting stage when applicable). */
  stage: TeamStage;
  hypothesis: HypothesisSpec | null;
  strategy: StrategySpec | null;
  findings: Finding[];
  replication: ReplicationResult | null;
  /** The fact-checker's evidence adjudication; null when that stage was not reached. */
  factCheck: FactCheckResult | null;
  /** The portfolio manager's construction decision; null when that stage was not reached. */
  portfolio: PortfolioDecision | null;
  /**
   * Minority opinions (critic / factChecker / portfolioManager) whose stance
   * differed from the aggregated verdict. Persisted with the run as audit evidence.
   */
  dissent: DissentEntry[];
  gates: GateOutcome[];
  /** Number of role invocations attempted, including a failed one. */
  roleCalls: number;
}

/** Raised when a role returns something that does not match its schema. */
export class RoleOutputError extends Error {
  readonly role: RoleName;
  readonly issues: string[];

  constructor(role: RoleName, message: string, issues: string[] = []) {
    super(message);
    this.name = "RoleOutputError";
    this.role = role;
    this.issues = issues;
  }
}
