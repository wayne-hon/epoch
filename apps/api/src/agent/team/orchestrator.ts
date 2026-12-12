import { randomUUID } from "node:crypto";
import { formatIssues, type JsonObject } from "@epoch/agent";
import { z } from "zod";
import { buildRolePrompt, createRoleContext, parseRoleOutput } from "./roles";
import {
  type DissentEntry,
  denyAllGate,
  type ExistingPortfolio,
  ExistingPortfolioSchema,
  type FactCheckResult,
  FactCheckResultSchema,
  type Finding,
  FindingSchema,
  type FrozenDataContract,
  FrozenDataContractSchema,
  type GateCallback,
  type GateOutcome,
  type GateRequest,
  type HypothesisSpec,
  HypothesisSpecSchema,
  type PortfolioDecision,
  PortfolioDecisionSchema,
  type PortfolioProvider,
  type ReplicationResult,
  ReplicationResultSchema,
  ROLE_NAMES,
  type RoleCallUsage,
  type RoleName,
  RoleOutputError,
  type RoleRunner,
  type StrategySpec,
  StrategySpecSchema,
  type TeamRunRequest,
  type TeamRunResult,
  type TeamStage,
  type TeamVerdict,
} from "./types";

/** Critic output: a possibly empty list of adversarial findings. */
const FindingsSchema = z.array(FindingSchema).max(100);

export interface TeamGates {
  /** Gate 1: human approval of the proposed hypothesis. */
  hypothesis: GateCallback;
  /** Gate 2: human approval of the aggregated verdict. */
  final: GateCallback;
}

/**
 * One role call's spend, stamped with the run that paid for it.
 *
 * The runner measures the call (it is the only layer that sees the agent);
 * the orchestrator adds `runId`, which is what makes a team run attributable
 * even though a team run has no chat session. Sinks may persist this; they are
 * expected to warn and swallow their own write failures.
 */
export interface TeamRoleUsageEvent extends RoleCallUsage {
  runId: string;
}

export interface TeamOrchestratorOptions {
  /** Injected model boundary. The orchestrator never imports a provider. */
  runner: RoleRunner;
  /** Immutable dataset contract shared by the roles that need data. */
  dataContract: FrozenDataContract;
  /** Human gates. Omitted gates deny by default (fail-closed). */
  gates?: Partial<TeamGates>;
  /**
   * Resolves the current portfolio for the portfolioManager stage when the
   * request does not carry one explicitly. Omitted means "no portfolio data":
   * the role receives `existingPortfolio: null` and must not invent a weight.
   * The API wires a provider that reads the latest stored snapshot; tests inject
   * a fake.
   */
  portfolioProvider?: PortfolioProvider;
  /** Deterministic run ids for tests; defaults to a UUID. */
  createRunId?: () => string;
  /**
   * Observes the spend of every role call, stamped with this run's id.
   *
   * Called after each role finished (or failed) and awaited, so a persistent
   * sink is complete before the next stage. An observer that throws is swallowed
   * by the orchestrator: usage accounting must never change a research verdict.
   */
  onRoleUsage?: (event: TeamRoleUsageEvent) => void | Promise<void>;
}

export interface AggregateInput {
  findings: readonly Finding[];
  replication: ReplicationResult | null;
  /**
   * The fact-checker's adjudication. Omitted by callers of the four-role
   * pipeline and by pure aggregation tests; absence means "no fact-check stage
   * ran", not "verified".
   */
  factCheck?: FactCheckResult | null;
  /**
   * The portfolio manager's decision. Omitted when the portfolio stage did not
   * run; absence never relaxes the evidence rules above.
   */
  portfolio?: PortfolioDecision | null;
}

export interface AggregateDecision {
  verdict: TeamVerdict;
  reason: string;
  /** High-severity findings that replication did not rebut. */
  unresolvedHigh: Finding[];
  /** High-severity findings that replication explicitly rebutted. */
  refutedHigh: Finding[];
  /** Minority opinions recorded against this verdict (never a second vote). */
  dissent: DissentEntry[];
}

function summarizeFindings(findings: readonly Finding[]): string {
  return findings
    .slice(0, 3)
    .map(
      (finding) => `[${finding.category}/${finding.severity}] ${finding.statement.slice(0, 160)}`,
    )
    .join("; ");
}

/** Short human-readable summary of a list of evidence gaps. */
function summarizeEvidenceGaps(values: readonly string[], limit = 3): string {
  const unique = [...new Set(values.filter((value) => value.trim().length > 0))];
  if (unique.length === 0) return "unspecified evidence gap";
  return unique.slice(0, limit).join("; ");
}

/** A portfolio decision's implied verdict, used only for minority reporting. */
function impliedPortfolioVerdict(decision: PortfolioDecision["decision"]): TeamVerdict {
  switch (decision) {
    case "include":
      return "pass";
    case "park":
      return "no_trade";
    case "reject":
      return "reject";
  }
}

/**
 * Records the adjudicating roles' minority stances.
 *
 * The critic emits findings, not a verdict, so its blocking stance is "reject"
 * exactly when it reported a high-severity finding. A dissent entry never
 * changes the aggregated verdict; it exists so the losing argument is auditable
 * and visible to the human at the final gate.
 */
function collectDissent(input: {
  findings: readonly Finding[];
  factCheck: FactCheckResult | null;
  portfolio: PortfolioDecision | null;
  verdict: TeamVerdict;
}): DissentEntry[] {
  const dissent: DissentEntry[] = [];
  const blockingFindings = input.findings.filter((finding) => finding.severity === "high");
  if (blockingFindings.length > 0 && input.verdict !== "reject") {
    dissent.push({
      role: "critic",
      verdict: "reject",
      reason: `The critic reported ${blockingFindings.length} high-severity finding(s) that the final verdict did not reject.`,
    });
  }

  if (input.factCheck) {
    const implied: TeamVerdict = input.factCheck.verified ? "pass" : "reject";
    if (implied !== input.verdict) {
      dissent.push({
        role: "factChecker",
        verdict: implied,
        reason: input.factCheck.verified
          ? "The fact-checker verified the evidence, but the team did not pass the strategy."
          : `The fact-checker could not verify the evidence: ${summarizeEvidenceGaps([
              ...input.factCheck.issues,
              ...input.factCheck.missingEvidence,
            ])}.`,
      });
    }
  }

  if (input.portfolio) {
    const implied = impliedPortfolioVerdict(input.portfolio.decision);
    if (implied !== input.verdict) {
      dissent.push({
        role: "portfolioManager",
        verdict: implied,
        reason: input.portfolio.rationale,
      });
    }
  }

  return dissent;
}

/**
 * Turns critic findings, the independent replication, the fact-check and the
 * portfolio decision into one fail-closed verdict.
 *
 * Rules (fail-closed, in order):
 * 1. A high-severity finding that replication did not rebut means `reject`.
 * 2. Missing or insufficient replication evidence means `no_trade` — the team
 *    says it will not trade instead of inventing a reason to proceed.
 * 3. A replication that fails to reproduce, or disagrees with the implementer,
 *    means `reject`.
 * 4. A fact-checker that could not verify the evidence means `reject`. Only
 *    evidence the team can point at is allowed to clear the strategy.
 * 5. A portfolio `reject` means `reject`; a portfolio `park` means `no_trade`.
 * 6. Otherwise `pass`.
 *
 * Rule order matters: when replication evidence is insufficient the answer is
 * `no_trade` even if a later stage would also reject. Both are fail-closed, and
 * "we cannot tell" is more honest than "we reject on unproven grounds".
 *
 * A refutation only counts when the replication itself is trustworthy
 * (`evidenceSufficient && reproduced`), matching the aggressiveness of the
 * critic: an unproven refutation cannot clear a high finding.
 */
export function aggregateVerdict(input: AggregateInput): AggregateDecision {
  const { findings, replication } = input;
  const factCheck = input.factCheck ?? null;
  const portfolio = input.portfolio ?? null;
  const trustworthy = replication
    ? replication.evidenceSufficient && replication.reproduced
    : false;
  const refutedCategories = new Set(
    trustworthy && replication
      ? replication.refutations.map((refutation) => refutation.category)
      : [],
  );

  const refutedHigh = findings.filter(
    (finding) => finding.severity === "high" && refutedCategories.has(finding.category),
  );
  const unresolvedHigh = findings.filter(
    (finding) => finding.severity === "high" && !refutedCategories.has(finding.category),
  );

  const decide = (verdict: TeamVerdict, reason: string): AggregateDecision => ({
    verdict,
    reason,
    unresolvedHigh,
    refutedHigh,
    dissent: collectDissent({ findings, factCheck, portfolio, verdict }),
  });

  if (unresolvedHigh.length > 0) {
    return decide(
      "reject",
      `Rejected: ${unresolvedHigh.length} high-severity finding(s) were not rebutted by replication (${summarizeFindings(unresolvedHigh)}).`,
    );
  }

  if (!replication) {
    return decide(
      "no_trade",
      "Insufficient evidence: no independent replication was produced. No trade (不交易).",
    );
  }

  if (!replication.evidenceSufficient) {
    return decide(
      "no_trade",
      "Insufficient evidence: the independent replication reported that the evidence is insufficient to decide. No trade (不交易).",
    );
  }

  if (!replication.reproduced) {
    return decide("reject", "Rejected: independent replication could not reproduce the result.");
  }

  if (!replication.consistentWithImplementer) {
    return decide(
      "reject",
      "Rejected: independent replication disagrees with the implementer's result.",
    );
  }

  if (factCheck && !factCheck.verified) {
    return decide(
      "reject",
      `Rejected: the fact-checker could not verify the evidence (${summarizeEvidenceGaps([
        ...factCheck.issues,
        ...factCheck.missingEvidence,
      ])}).`,
    );
  }

  if (portfolio?.decision === "reject") {
    return decide("reject", `Rejected by portfolio review: ${portfolio.rationale}`);
  }

  if (portfolio?.decision === "park") {
    return decide(
      "no_trade",
      `Portfolio review parked the strategy: ${portfolio.rationale} No trade (不交易).`,
    );
  }

  if (findings.length > 0) {
    return decide(
      "pass",
      `Passed after independent replication; ${findings.length} non-blocking finding(s) remain (${summarizeFindings(findings)}).`,
    );
  }

  return decide("pass", "Passed after independent replication with no blocking findings.");
}

function toJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/**
 * The adversarial research pipeline:
 *
 * proposer -> (human gate 1) -> implementer -> critic -> replicator
 *   -> factChecker -> portfolioManager -> (human gate 2)
 *
 * Every role gets a brand-new context containing only the structured JSON it is
 * allowed to see, and its output is validated with Zod before the next stage.
 * Any invalid output fails the run immediately; no partial artifact is passed
 * on. Gates are injected callbacks and deny unless a human explicitly approves.
 * The two evidence-review roles never vote: their disagreement with the
 * aggregated verdict is recorded in `dissent`, and the human gate stays the
 * deciding authority.
 */
export class TeamOrchestrator {
  private readonly runner: RoleRunner;
  private readonly dataContract: FrozenDataContract;
  private readonly gates: TeamGates;
  private readonly portfolioProvider: PortfolioProvider;
  private readonly createRunId: () => string;
  private readonly onRoleUsage: ((event: TeamRoleUsageEvent) => void | Promise<void>) | undefined;

  constructor(options: TeamOrchestratorOptions) {
    const contract = FrozenDataContractSchema.safeParse(options.dataContract);
    if (!contract.success) {
      throw new TypeError(`Invalid frozen data contract: ${formatIssues(contract.error)}`);
    }
    this.dataContract = contract.data;
    this.runner = options.runner;
    this.gates = {
      hypothesis: options.gates?.hypothesis ?? denyAllGate,
      final: options.gates?.final ?? denyAllGate,
    };
    // Default is "no portfolio data", never an empty book: a missing provider
    // must not look like a fully-cash portfolio the role can size against.
    this.portfolioProvider = options.portfolioProvider ?? (() => null);
    this.createRunId = options.createRunId ?? (() => `team-${randomUUID()}`);
    this.onRoleUsage = options.onRoleUsage;
  }

  /**
   * Resolves the book handed to the portfolioManager.
   *
   * An explicit `request.portfolio` is validated and wins over the provider; a
   * `portfolioSnapshotId` is passed through to the provider, which decides how to
   * load it. `null` means "no portfolio data" and is a legitimate answer.
   */
  private async resolvePortfolio(request: TeamRunRequest): Promise<ExistingPortfolio | null> {
    if (request.portfolio !== undefined) {
      const parsed = ExistingPortfolioSchema.safeParse(request.portfolio);
      if (!parsed.success) {
        throw new TypeError(`Invalid portfolio: ${formatIssues(parsed.error)}`);
      }
      return parsed.data;
    }
    return this.portfolioProvider(request);
  }

  async run(request: TeamRunRequest): Promise<TeamRunResult> {
    const question = typeof request.question === "string" ? request.question.trim() : "";
    if (!question) {
      throw new TypeError("TeamOrchestrator.run requires a non-empty research question");
    }

    const runId = this.createRunId();
    const gates: GateOutcome[] = [];
    let roleCalls = 0;
    let hypothesis: HypothesisSpec | null = null;
    let strategy: StrategySpec | null = null;
    let findings: Finding[] = [];
    let replication: ReplicationResult | null = null;
    let factCheck: FactCheckResult | null = null;
    let portfolio: PortfolioDecision | null = null;
    let dissent: DissentEntry[] = [];

    const result = (
      overrides: Pick<TeamRunResult, "status" | "verdict" | "reason" | "stage">,
    ): TeamRunResult => ({
      runId,
      status: overrides.status,
      verdict: overrides.verdict,
      reason: overrides.reason,
      stage: overrides.stage,
      hypothesis,
      strategy,
      findings,
      replication,
      factCheck,
      portfolio,
      dissent,
      gates: [...gates],
      roleCalls,
    });

    /**
     * A role failure. The evidence-review roles (`factChecker`,
     * `portfolioManager`) sit inside the aggregation phase, so their invalid
     * output is reported under stage `aggregation` while the reason still names
     * the exact role that failed.
     */
    const failed = (stage: TeamStage, error: unknown, role?: RoleName): TeamRunResult => {
      const message = error instanceof Error ? error.message : String(error);
      const namedRole: RoleName | null =
        role ?? ((ROLE_NAMES as readonly string[]).includes(stage) ? (stage as RoleName) : null);
      return result({
        status: "failed",
        verdict: "no_trade",
        reason: `${namedRole ? `Role "${namedRole}"` : `Stage "${stage}"`} failed: ${message} No trade (不交易).`,
        stage,
      });
    };

    const runRole = async <TSchema extends z.ZodType>(
      role: RoleName,
      input: JsonObject,
      schema: TSchema,
    ): Promise<z.infer<TSchema>> => {
      const context = createRoleContext(role, input);
      const prompt = buildRolePrompt(role, context.input);
      roleCalls += 1;
      // The runner measures the call and hands it back through this observer,
      // which stamps the run id. Swallowing observer errors here is what keeps
      // a broken ledger from turning a completed run into a failed one.
      const output = await this.runner(role, prompt, context, async (usage) => {
        try {
          await this.onRoleUsage?.({ runId, ...usage });
        } catch {
          // The sink owns its own warning; the run must not fail because of it.
        }
      });
      return parseRoleOutput(role, schema, output);
    };

    const askGate = async (
      gateRequest: GateRequest,
    ): Promise<{ approved: boolean; reason: string }> => {
      const callback = gateRequest.gate === "hypothesis" ? this.gates.hypothesis : this.gates.final;
      try {
        const decision = await callback(gateRequest);
        if (decision?.approved !== true) {
          return {
            approved: false,
            reason: decision?.reason?.trim() || "the gate did not approve",
          };
        }
        return { approved: true, reason: decision.reason?.trim() || "approved by human gate" };
      } catch (error) {
        // A broken gate must never approve work by accident.
        return {
          approved: false,
          reason: `gate callback threw: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    };

    // 1. Proposer — one falsifiable hypothesis, no data access.
    try {
      const proposerInput: Record<string, unknown> = { question };
      if (request.hypothesisId) proposerInput.hypothesisId = request.hypothesisId;
      hypothesis = await runRole("proposer", toJsonObject(proposerInput), HypothesisSpecSchema);
    } catch (error) {
      return failed("proposer", error);
    }

    // 2. Human gate 1 — approve the hypothesis before any implementation.
    const hypothesisGate = await askGate({ gate: "hypothesis", runId, hypothesis });
    gates.push({
      gate: "hypothesis",
      approved: hypothesisGate.approved,
      reason: hypothesisGate.reason,
    });
    if (!hypothesisGate.approved) {
      return result({
        status: "halted",
        verdict: "no_trade",
        reason: `Hypothesis gate denied: ${hypothesisGate.reason} No trade (不交易).`,
        stage: "hypothesis_gate",
      });
    }

    // 3. Implementer — approved hypothesis + frozen contract only.
    try {
      strategy = await runRole(
        "implementer",
        toJsonObject({ hypothesis, dataContract: this.dataContract }),
        StrategySpecSchema,
      );
      if (strategy.dataContractId !== this.dataContract.id) {
        throw new RoleOutputError(
          "implementer",
          `strategy.dataContractId "${strategy.dataContractId}" does not match the frozen contract "${this.dataContract.id}"`,
        );
      }
    } catch (error) {
      return failed("implementer", error);
    }

    // 4. Critic — read-only audit of the implementation and any external results.
    try {
      findings = await runRole(
        "critic",
        toJsonObject({
          hypothesis,
          dataContract: this.dataContract,
          strategy,
          results: request.implementationResult ?? null,
        }),
        FindingsSchema,
      );
    } catch (error) {
      return failed("critic", error);
    }

    // 5. Replicator — hypothesis + frozen contract only; no implementation, no findings.
    try {
      replication = await runRole(
        "replicator",
        toJsonObject({ hypothesis, dataContract: this.dataContract }),
        ReplicationResultSchema,
      );
    } catch (error) {
      return failed("replicator", error);
    }

    // 6. Fact-checker — evidence adjudication only: hypothesis + strategy +
    //    frozen contract + replication. It never sees the critic's findings, and
    //    a "verified" answer that lists missing evidence is rejected by its schema.
    try {
      factCheck = await runRole(
        "factChecker",
        toJsonObject({
          hypothesis,
          dataContract: this.dataContract,
          strategy,
          replication,
        }),
        FactCheckResultSchema,
      );
    } catch (error) {
      return failed("aggregation", error, "factChecker");
    }

    // 7. Portfolio manager — construction and risk only. The book comes from the
    //    request or from the injected provider (the API reads the latest stored
    //    snapshot); `null` means "no portfolio data", which the role must not turn
    //    into a fabricated weight. A failing lookup fails the run: silently
    //    substituting null would let the role decide on data it never received.
    let existingPortfolio: ExistingPortfolio | null;
    try {
      existingPortfolio = await this.resolvePortfolio(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return result({
        status: "failed",
        verdict: "no_trade",
        reason: `Portfolio lookup failed: ${message} No trade (不交易).`,
        stage: "aggregation",
      });
    }
    try {
      portfolio = await runRole(
        "portfolioManager",
        toJsonObject({ strategy, factCheck, existingPortfolio }),
        PortfolioDecisionSchema,
      );
    } catch (error) {
      return failed("aggregation", error, "portfolioManager");
    }

    // 8. Aggregate evidence, then let a human approve the final verdict.
    const decision = aggregateVerdict({ findings, replication, factCheck, portfolio });
    dissent = decision.dissent;
    const finalGate = await askGate({
      gate: "final",
      runId,
      verdict: decision.verdict,
      reason: decision.reason,
      hypothesis,
      strategy,
      findings,
      replication,
      factCheck,
      portfolio,
      dissent,
    });
    gates.push({
      gate: "final",
      approved: finalGate.approved,
      reason: finalGate.reason,
    });
    if (!finalGate.approved) {
      return result({
        status: "halted",
        verdict: "no_trade",
        reason: `Final gate denied: ${finalGate.reason} No trade (不交易).`,
        stage: "final_gate",
      });
    }

    return result({
      status: "completed",
      verdict: decision.verdict,
      reason: decision.reason,
      stage: "aggregation",
    });
  }
}
