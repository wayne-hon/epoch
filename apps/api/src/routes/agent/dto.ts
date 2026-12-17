import { AgentMessageOpenAPISchema } from "@epoch/agent";
import { type Effort, efforts } from "@epoch/agent/workspace";
import type { TeamRun } from "@epoch/core";
import { AGENT_USAGE_ROLES } from "@epoch/db";
import { z } from "zod";
import { AGENT_USAGE_DEFAULT_LIMIT, AGENT_USAGE_MAX_LIMIT } from "../../agent/service";
import {
  FindingSchema,
  HypothesisSpecSchema,
  ReplicationResultSchema,
  StrategySpecSchema,
} from "../../agent/team";

/**
 * Wire contracts and DTO mappers for the agent routes.
 *
 * The schemas are the OpenAPI source of truth; the mappers below turn a
 * service/persistence row into exactly the documented response shape, so route
 * handlers never reshape a payload by hand.
 */

export const AgentSessionSchema = z.object({
  workspaceId: z.uuid().nullable(),
  effort: z.enum(efforts),
  archived: z.boolean(),
  parentId: z.string().nullable(),
  id: z.uuid(),
  title: z.string(),
  model: z.string(),
  provider: z.string(),
  /** 专家模式（preset）id；null = 标准模式。 */
  presetId: z.string().nullable(),
  enabledTools: z.array(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  running: z.boolean(),
});

/**
 * Session token spend. `limit: 0` (and `remaining: null`) means the session is
 * unlimited — the default for the demo provider.
 */
export const AgentBudgetSchema = z.object({
  limit: z.number().int().nonnegative(),
  used: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative().nullable(),
  estimated: z.boolean(),
});

export const AgentSessionDetailSchema = AgentSessionSchema.extend({
  messages: z.array(AgentMessageOpenAPISchema),
  budget: AgentBudgetSchema,
});

export const AgentSessionListSchema = z.object({
  workspaces: z.array(z.object({ id: z.uuid(), name: z.string() })),
  models: z.array(z.string()),
  sessions: z.array(AgentSessionSchema),
});

/**
 * One session's token usage as returned by `GET /api/v1/agent/usage`.
 *
 * `used` is provider-reported usage plus re-derived character estimates;
 * `estimated: true` says the number is not purely measured.
 */
export const AgentUsageSessionSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  model: z.string(),
  used: z.number().int().nonnegative(),
  estimated: z.boolean(),
  updatedAt: z.string(),
});

export const AgentUsageTotalsSchema = z.object({
  used: z.number().int().nonnegative(),
  estimated: z.boolean(),
  /** Additive split of `used`: measured tokens (`used === real + estimatedTokens`). */
  real: z.number().int().nonnegative(),
  /** Additive split of `used`: character-estimated tokens. */
  estimatedTokens: z.number().int().nonnegative(),
});

/** The roles a usage event can be attributed to (`assistant` = a chat turn). */
export const AgentUsageRoleSchema = z.enum([...AGENT_USAGE_ROLES]);

/** Per-role spend from the usage ledger. */
export const AgentUsageRoleTotalsSchema = z.object({
  tokens: z.number().int().nonnegative(),
  real: z.number().int().nonnegative(),
  estimated: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
});

/**
 * Role-attributed spend by role. Roles that never ran are absent rather than
 * zero, hence `partialRecord` (the key set is open) instead of `record`.
 */
export const AgentUsageByRoleSchema = z.partialRecord(
  AgentUsageRoleSchema,
  AgentUsageRoleTotalsSchema,
);

/**
 * One recent usage event (`agent_usage_events` row).
 *
 * Exactly one of `sessionId` / `runId` is set: a chat turn is attributed to its
 * session, a team role call to its run (a team run has no session).
 */
export const AgentUsageEventSchema = z.object({
  id: z.uuid(),
  sessionId: z.uuid().nullable(),
  runId: z.string().nullable(),
  role: AgentUsageRoleSchema,
  model: z.string(),
  tokens: z.number().int().nonnegative(),
  estimated: z.boolean(),
  task: z.string().nullable(),
  createdAt: z.string(),
});

export const AgentUsageSchema = z.object({
  /** Transcript replay per session: unchanged, backward compatible. */
  sessions: z.array(AgentUsageSessionSchema),
  totals: AgentUsageTotalsSchema,
  /** Role-attributed spend from the usage ledger. */
  byRole: AgentUsageByRoleSchema,
  /** Newest role-attributed events, capped at 20 per response. */
  events: z.array(AgentUsageEventSchema),
});

/** `sessionId` narrows the report to one session; `limit` caps the aggregate. */
export const AgentUsageQuerySchema = z.object({
  sessionId: z.uuid().optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(AGENT_USAGE_MAX_LIMIT)
    .default(AGENT_USAGE_DEFAULT_LIMIT),
});

export const CreateSessionSchema = z.object({
  workspaceId: z.uuid().nullable().optional(),
  title: z.string().trim().max(80).optional(),
  /** Expert mode chosen at creation; omitted = standard. */
  presetId: z.string().min(1).optional(),
});

export const PromptBodySchema = z.object({
  text: z.string().trim().min(1).max(4_000),
  mode: z.enum(["prompt", "steer", "followUp"]).default("prompt"),
});

export const SessionParamsSchema = z.object({ id: z.uuid() });

/** Request body for one adversarial research-team run. */
export const TeamRunBodySchema = z.object({
  question: z.string().trim().min(1).max(4_000),
  hypothesisId: z.uuid().optional(),
  /**
   * Stored portfolio snapshot to hand to the portfolioManager; omitted means the
   * latest snapshot (or no portfolio, when the store has none yet).
   */
  portfolioSnapshotId: z.uuid().optional(),
});

export const TeamGateOutcomeSchema = z.object({
  gate: z.enum(["hypothesis", "final"]),
  approved: z.boolean(),
  reason: z.string(),
});

export const TeamRunStatusSchema = z.enum(["completed", "halted", "failed"]);
export const TeamVerdictSchema = z.enum(["pass", "reject", "no_trade"]);
export const TeamRunStageSchema = z.enum([
  "proposer",
  "implementer",
  "critic",
  "replicator",
  "hypothesis_gate",
  "final_gate",
  "aggregation",
]);

/** `TeamRunResult` from `agent/team/types.ts`, mirrored for OpenAPI only. */
export const TeamRunResultSchema = z.object({
  runId: z.string(),
  status: TeamRunStatusSchema,
  verdict: TeamVerdictSchema,
  reason: z.string(),
  stage: TeamRunStageSchema,
  hypothesis: HypothesisSpecSchema.nullable(),
  strategy: StrategySpecSchema.nullable(),
  findings: z.array(FindingSchema),
  replication: ReplicationResultSchema.nullable(),
  gates: z.array(TeamGateOutcomeSchema),
  roleCalls: z.number().int().nonnegative(),
});

/**
 * One persisted run's summary columns (`TeamRun` from `@epoch/core` minus the
 * full result document). The listing endpoint returns this shape so a run list
 * stays small even when the audited payload is large.
 */
export const TeamRunSummarySchema = z.object({
  id: z.uuid(),
  runId: z.string(),
  hypothesisId: z.uuid().nullable(),
  question: z.string(),
  status: TeamRunStatusSchema,
  verdict: TeamVerdictSchema,
  stage: TeamRunStageSchema,
  createdAt: z.string(),
});

/** A persisted run plus its complete audited `TeamRunResult` document. */
export const TeamRunDetailSchema = TeamRunSummarySchema.extend({ result: TeamRunResultSchema });

export const TeamRunListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const TeamRunParamsSchema = z.object({
  runId: z.string().trim().min(1).max(200),
});

/** One human gate decision. `reason` is mandatory: a gate always records why. */
export const TeamGateBodySchema = z.object({
  gate: z.enum(["hypothesis", "final"]),
  approved: z.boolean(),
  reason: z.string().trim().min(1).max(2_000),
});

export function toSessionDto(session: {
  workspaceId: string | null;
  effort: Effort;
  archived: boolean;
  parentId: string | null;
  id: string;
  title: string;
  model: string;
  provider: string;
  presetId: string | null;
  enabledTools?: string[];
  createdAt: string;
  updatedAt: string;
}) {
  return {
    workspaceId: session.workspaceId,
    effort: session.effort,
    archived: session.archived,
    parentId: session.parentId,
    id: session.id,
    title: session.title,
    model: session.model,
    provider: session.provider,
    presetId: session.presetId,
    ...(session.enabledTools ? { enabledTools: session.enabledTools } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    running: false,
  };
}

export function toTeamRunSummary(run: TeamRun) {
  return {
    id: run.id,
    runId: run.runId,
    hypothesisId: run.hypothesisId,
    question: run.question,
    status: run.status,
    verdict: run.verdict,
    stage: run.stage,
    createdAt: run.createdAt,
  };
}

export function toTeamRunDetail(run: TeamRun) {
  return { ...toTeamRunSummary(run), result: run.result };
}
