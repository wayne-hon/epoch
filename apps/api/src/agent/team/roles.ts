import {
  Agent,
  type AgentTool,
  formatIssues,
  type JsonObject,
  type Model,
  type StreamFn,
} from "@epoch/agent";
import type { z } from "zod";
import {
  type AgentTask,
  type ModelRoutingConfig,
  type ModelTier,
  resolveRoutedModel,
  taskTier,
} from "../router";
import { type ReplayedUsage, replayMessageUsage } from "../usage";
import {
  type RoleContext,
  type RoleName,
  RoleOutputError,
  type RoleRunner,
  type RoleUsageObserver,
} from "./types";

/**
 * Role isolation rules and prompt construction.
 *
 * Each role owns a small system prompt that states what it may read, what it
 * must never do and which JSON shape it must return. Prompts are pure functions
 * of the role and its fresh context, so a run is reproducible.
 */

export const ROLE_SYSTEM_PROMPTS: Record<RoleName, string> = {
  proposer: `You are the PROPOSER of an adversarial quantitative research team.

Your only job is to state exactly ONE falsifiable economic hypothesis.

Boundaries:
- You may not read price data, candles, indicators or backtest output.
- You may not write code, propose entry/exit rules, parameters or a trade.
- You may not see the implementer, critic or replicator.
- If you cannot state a falsifiable claim from the research question, return a hypothesis whose nullHypothesis says it is untestable.

Return a single JSON object, no markdown, with exactly this shape:
{
  "economicClaim": string,
  "dependentVariable": string,
  "predictors": string[],
  "sample": { "universe": string, "start": string, "end": string, "frequency": "1d" | "1h" | "1w" },
  "nullHypothesis": string,
  "falsificationTest": string
}`,
  implementer: `You are the IMPLEMENTER of an adversarial quantitative research team.

You receive exactly one approved hypothesis and one frozen data contract. Turn the hypothesis into a concrete, testable strategy specification.

Boundaries:
- You may not read the research question, earlier implementations, backtest results or criticism.
- You may not run code, execute a backtest or invent data outside the frozen contract.
- You may not change the hypothesis or the data contract.

Return a single JSON object, no markdown, with exactly this shape:
{
  "name": string,
  "thesis": string,
  "entryRules": string[],
  "exitRules": string[],
  "parameters": { "<name>": number | string | boolean },
  "dataContractId": string,
  "riskControls": string[]
}`,
  critic: `You are the CRITIC of an adversarial quantitative research team.

You are read-only. You audit the proposed strategy and any supplied execution results.

Boundaries:
- You may not modify the hypothesis, the strategy, the data or any result.
- You may not write code or run a backtest.
- You may not accept claims without evidence; cite the rule, parameter or result that supports each finding.
- Categories: lookahead | overfitting | cost | capacity | regime | data.
- Severities: low | medium | high. Reserve "high" for flaws that invalidate the result.

Return a single JSON array, no markdown, of findings (an empty array is valid):
[{ "category": string, "severity": string, "statement": string, "evidence": string }]`,
  replicator: `You are the REPLICATOR of an adversarial quantitative research team.

You receive only the hypothesis and the frozen data contract. Independently re-derive the test and reproduce it without looking at the reference implementation.

Boundaries:
- You may not read the implementer's strategy, the research question or the critic's findings.
- The runner executing you is responsible for the independent reproduction and for comparing it with the reference implementation; do not guess code you cannot see.
- Report whether the evidence is sufficient to decide, not just whether it is favourable.
- Refutations rebut finding categories your independent run rules out (for example: "cost" still clears after fees).

Return a single JSON object, no markdown, with exactly this shape:
{
  "roundTripResult": { "trades": number, "sharpe": number | null, "totalReturn": number | null, "bars": number, "notes": string },
  "reproduced": boolean,
  "consistentWithImplementer": boolean,
  "evidenceSufficient": boolean,
  "refutations": [{ "category": string, "reason": string }]
}`,
  factChecker: `You are the FACT-CHECKER of an adversarial quantitative research team.

You receive the proposer's hypothesis, the frozen data contract, the implementer's strategy specification and the replicator's result. You adjudicate EVIDENCE, not the trade.

Boundaries:
- You may not read the research question, the critic's findings, earlier runs or any transcript.
- You may not modify anything and you may not write code or run a backtest.
- You may not guess: if a material claim (sample window, field, parameter, cost assumption, replication number) cannot be traced to the structured input, it is missing evidence.
- verified=true is only allowed when every material claim traces to the supplied input and no missing evidence remains. When evidence is missing, contradictory or unverifiable, you must return verified=false.
- List concrete issues and the exact evidence you would need in missingEvidence.

Return a single JSON object, no markdown, with exactly this shape:
{
  "verified": boolean,
  "issues": string[],
  "missingEvidence": string[]
}`,
  portfolioManager: `You are the PORTFOLIO MANAGER of an adversarial quantitative research team.

You receive a strategy summary that passed evidence review, the fact-check result, and the current portfolio: { "asOf": string, "nav": number, "positions": [{ "symbol": string, "weight": number, "shares"?: number, "marketValue"?: number }] }. existingPortfolio is null when this run has no portfolio snapshot. You decide whether the candidate enters the book, is parked, or is rejected.

Boundaries:
- You may not read the research question, the critic's findings or the full replication transcript.
- You may not modify the strategy, and you may not run code or a backtest.
- Weights are fractions of NAV (0.05 = 5%); existing positions show current concentration. Reason about the candidate's fit against those weights, single-name concentration, sector/liquidity limits and the risk flags you raise.
- No portfolio data (existingPortfolio is null) means there is no position-sizing evidence: you may only park or reject, or (if the evidence otherwise supports it) include while omitting "weight". Never fabricate a weight.
- Risk flags are concrete constraints (concentration, sector exposure, liquidity, regime, missing data), not vague warnings.
- include = the candidate may enter the book; park = keep researching, do not trade now; reject = do not pursue this candidate.

Return a single JSON object, no markdown, with exactly this shape:
{
  "decision": "include" | "park" | "reject",
  "weight": number (0..1, omit when there is no portfolio evidence),
  "rationale": string,
  "riskFlags": string[]
}`,
};

const ROLE_RULES: Record<RoleName, string> = {
  proposer: "State one falsifiable hypothesis. You cannot read market data or write code.",
  implementer:
    "Implement the approved hypothesis over the frozen data contract. You get no history and no results.",
  critic: "Audit only. Report findings; never modify or execute anything.",
  replicator:
    "Reproduce independently from the hypothesis and the frozen data contract only. Never read the implementation.",
  factChecker:
    "Adjudicate evidence only. Confirm only what the structured input proves; list everything that is missing.",
  portfolioManager:
    "Decide include/park/reject on portfolio and risk grounds only. No portfolio data means park/reject or no weight; never invent a weight.",
};

/**
 * Builds the user-facing instruction for a role from its isolated JSON input.
 * The input is embedded verbatim so the model sees structured data, not a
 * shared chat transcript.
 */
export function buildRolePrompt(role: RoleName, input: JsonObject): string {
  return [
    `Role: ${role.toUpperCase()}`,
    ROLE_RULES[role],
    "",
    "Structured input (JSON only, no transcript):",
    JSON.stringify(input, null, 2),
    "",
    "Respond with JSON only. Do not wrap the response in prose.",
  ].join("\n");
}

/** Deep-clones JSON so a role cannot mutate another role's input by reference. */
function cloneJson<T>(value: T): T {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new Error("Role context must be JSON-serialisable");
  }
  return JSON.parse(encoded) as T;
}

/**
 * Creates a fresh context for one role invocation. Every call returns new
 * objects: no message history, no shared references, no previous role output
 * beyond what this role is explicitly allowed to see.
 */
export function createRoleContext(role: RoleName, input: JsonObject): RoleContext {
  return cloneJson<RoleContext>({ role, input });
}

interface JsonExtraction {
  ok: true;
  value: unknown;
}

interface JsonExtractionFailure {
  ok: false;
  error: string;
}

function extractJson(output: unknown): JsonExtraction | JsonExtractionFailure {
  if (output === null || output === undefined) {
    return { ok: false, error: "empty output" };
  }

  if (typeof output !== "string") {
    if (typeof output === "object") return { ok: true, value: output };
    return { ok: false, error: `expected JSON, got ${typeof output}` };
  }

  let text = output.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fenced?.[1]) text = fenced[1].trim();

  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    // Models sometimes prepend an explanation. Try the outermost JSON value.
    const start = text.search(/[[{]/);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (start >= 0 && end > start) {
      try {
        return { ok: true, value: JSON.parse(text.slice(start, end + 1)) };
      } catch {
        // fall through to the error below
      }
    }
    return { ok: false, error: "output was not valid JSON" };
  }
}

/**
 * Parses and validates one role's output against its schema.
 *
 * Anything that is not parseable JSON or does not match the schema is a role
 * failure: the orchestrator stops and never feeds the bad artifact forward.
 */
export function parseRoleOutput<TSchema extends z.ZodType>(
  role: RoleName,
  schema: TSchema,
  output: unknown,
): z.infer<TSchema> {
  const extracted = extractJson(output);
  if (!extracted.ok) {
    throw new RoleOutputError(role, `${role} ${extracted.error}`);
  }

  const parsed = schema.safeParse(extracted.value);
  if (!parsed.success) {
    throw new RoleOutputError(
      role,
      `${role} output does not match its schema: ${formatIssues(parsed.error)}`,
      parsed.error.issues.map((issue) => issue.message),
    );
  }
  return parsed.data;
}

/**
 * Role → router task map.
 *
 * The five research/evidence stages are judgement-heavy (`reason` → deep tier);
 * the portfolio manager decides how a candidate fits a book (`critique` → deep
 * tier as well). Mechanical work such as compaction summaries uses
 * `summarize` (fast tier) on the provider side, see `summarizeModelFor`.
 *
 * This map is the one place that decides "which tier does a role ask for"; the
 * router stays role-agnostic and the orchestrator never sees model ids.
 */
export const ROLE_TASKS: Readonly<Record<RoleName, AgentTask>> = {
  proposer: "reason",
  implementer: "reason",
  critic: "reason",
  replicator: "reason",
  factChecker: "reason",
  portfolioManager: "critique",
};

/** One recorded role→model resolution, for audit logs and tests (never persisted). */
export interface RoleCallAudit {
  role: RoleName;
  /** Router task this role maps to (`reason` / `critique`). */
  task: AgentTask;
  /** Tier actually used; `"default"` when routing is off or the tier is unconfigured. */
  tier: ModelTier;
  /** Model id the role's agent ran with. */
  model: string;
  /** `"env"` when a tier model was configured, `"default"` when `AGENT_MODEL` won. */
  reason: "env" | "default";
}

export interface AgentRoleRunnerOptions {
  model: Model;
  streamFn: StreamFn;
  /** Extra tools for a role. Defaults to none: this stage is text-only. */
  tools?: AgentTool[];
  /** Assistant turns per role call. Defaults to 1. */
  maxTurns?: number;
  /**
   * Per-role model selection. Omitted or `enabled: false` keeps every role on
   * `model`, which is the pre-routing behaviour.
   */
  routing?: ModelRoutingConfig;
  /**
   * Observes the model/tier resolved for each role call. `AgentService` wires
   * this to its logger so a run's `role → model` decisions are auditable even
   * though the run result document only counts role calls.
   */
  onRoleCall?: (call: RoleCallAudit) => void;
}

/**
 * Reports one role call's spend to the observer, never failing the call.
 *
 * A zero measurement writes nothing: the provider reported no usage and the
 * transcript estimate is empty, so there is no spend to attribute (and a
 * zero-token row would only inflate the ledger's call count). A throwing
 * observer is swallowed here — accounting is observability, not part of the
 * research pipeline, so a broken sink must not turn a valid artifact into a
 * failed run.
 */
async function reportRoleUsage(
  observer: RoleUsageObserver | undefined,
  call: { role: RoleName; model: string; usage: ReplayedUsage },
): Promise<void> {
  if (!observer || call.usage.used <= 0) return;
  try {
    await observer({
      role: call.role,
      task: ROLE_TASKS[call.role],
      model: call.model,
      tokens: call.usage.used,
      estimated: call.usage.estimated,
    });
  } catch {
    // Deliberately silent: the caller's logger owns sink-failure reporting, and
    // this layer must not depend on one to keep the run alive.
  }
}

/**
 * Production `RoleRunner`: a new `Agent` per call, so each role starts from an
 * empty transcript. It only depends on the injected model stream function, not
 * on a provider, and is therefore usable with the mock provider in tests or a
 * real provider in production.
 *
 * This is the only layer that needs replacing to wire real models into the
 * team; the orchestrator, schemas and aggregation stay untouched.
 *
 * Usage is measured from the call's own fresh transcript (`replayMessageUsage`),
 * so the recorded tokens are exactly the role's spend under the same rule the
 * session budget uses: provider-reported usage first, a character estimate
 * otherwise. A failed call is measured too — it may still have consumed tokens.
 */
export function createAgentRoleRunner(options: AgentRoleRunnerOptions): RoleRunner {
  const { model, streamFn } = options;
  const tools = options.tools ? [...options.tools] : [];
  const maxTurns = options.maxTurns ?? 1;

  /** Resolves one role's model + audit record from the routing switch. */
  function resolveRoleModel(role: RoleName): { model: Model; audit: RoleCallAudit } {
    const task = ROLE_TASKS[role];
    const route = resolveRoutedModel({
      task,
      env: options.routing?.env ?? { AGENT_MODEL: model.id },
      enabled: options.routing?.enabled ?? false,
    });
    // `reason: "env"` means a tier model was explicitly configured; otherwise
    // the default model won and the audit says so instead of claiming a tier.
    const tier: ModelTier = route.reason === "env" ? taskTier(task) : "default";
    const audit: RoleCallAudit = {
      role,
      task,
      tier,
      model: route.model,
      reason: route.reason,
    };
    options.onRoleCall?.(audit);
    if (route.model === model.id) return { model, audit };
    return { model: { ...model, id: route.model, label: route.model }, audit };
  }

  return async (role, prompt, _context, onUsage, signal) => {
    const resolved = resolveRoleModel(role);
    const agent = new Agent({
      systemPrompt: ROLE_SYSTEM_PROMPTS[role],
      model: resolved.model,
      tools,
      messages: [],
      streamFn,
      maxTurns,
      autoCompact: false,
    });

    try {
      signal?.throwIfAborted();
      const abort = () => agent.abort();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        await agent.prompt(prompt);
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    } finally {
      // Measured from this call's own transcript: every role call is a fresh
      // agent, so the replay total is this role's spend, not a running session.
      await reportRoleUsage(onUsage, {
        role,
        model: resolved.model.id,
        usage: replayMessageUsage(agent.state.messages),
      });
    }

    const assistant = agent.state.messages.findLast((message) => message.role === "assistant");
    if (assistant?.role !== "assistant") {
      throw new RoleOutputError(role, `${role} produced no assistant message`);
    }
    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
      throw new RoleOutputError(
        role,
        `${role} failed: ${assistant.errorMessage ?? assistant.stopReason}`,
      );
    }

    return assistant.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  };
}
