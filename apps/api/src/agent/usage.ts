import type { AgentMessage } from "@epoch/agent";
import type { AgentUsageEventRecord, AgentUsageRole, RoleUsageTotals } from "@epoch/db";
import { CHARS_PER_TOKEN, messageCharCount } from "./budget";

/**
 * Token-usage accounting for the agent surface.
 *
 * Two complementary views exist on purpose:
 *
 * 1. **Transcript replay** (`replayMessageUsage`) explains a *session's* spend
 *    without a write path: assistant messages already persist the provider's
 *    `usage`, and `AgentService.chargeBudget()` decides per turn whether a turn
 *    is charged with real usage or with a character estimate. Replaying exactly
 *    that rule means `GET /api/v1/agent/usage` stays explainable and survives an
 *    API restart by construction.
 * 2. **The usage ledger** (`agent_usage_events`, written by the service) records
 *    *which role* made each billable call: `assistant` for a session turn and
 *    `proposer` / `implementer` / … for one research-team role call. A transcript
 *    cannot answer that, because a team run is six isolated roles with no chat
 *    session.
 *
 * The report exposes both: `sessions` / `totals` remain the replay (backward
 * compatible), while `byRole` / `events` come from the ledger. They answer
 * different questions and are documented in `docs/subsystems/usage-attribution.md`.
 *
 * Best effort by design: estimates are not persisted in the transcript, so a
 * replay re-derives them from the messages that are still there. A compaction
 * that replaced older messages drops their share of the estimate — the same
 * limitation `tokensUsedFromMessages()` documents for budgets. The ledger does
 * not have that limitation: each row is written once, at charge time.
 */

export interface ReplayedUsage {
  /** Tokens the session budget would have charged (real usage first, estimates otherwise). */
  used: number;
  /** Provider-reported tokens only: the part that survives an API restart exactly. */
  real: number;
  /** Re-derived estimate for turns whose provider reported no usage. */
  estimatedTokens: number;
  /** True when at least one completed turn had to be estimated. */
  estimated: boolean;
}

/**
 * Replays the per-turn charge rule over messages in transcript order.
 *
 * The original estimate covered the whole transcript at the moment of the turn
 * (every request resends the context), so characters are accumulated as the
 * transcript is walked instead of estimating each message in isolation. Turns
 * that ended in `error`/`aborted` without usage were never charged and are not
 * charged here either.
 */
export function replayMessageUsage(messages: readonly AgentMessage[]): ReplayedUsage {
  let chars = 0;
  let used = 0;
  let real = 0;
  let estimatedTokens = 0;
  let estimated = false;

  for (const message of messages) {
    chars += messageCharCount(message);
    if (message.role !== "assistant") continue;

    const reported = Math.ceil(message.usage.totalTokens);
    if (Number.isFinite(reported) && reported > 0) {
      used += reported;
      real += reported;
      continue;
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;

    const estimate = Math.ceil(chars / CHARS_PER_TOKEN);
    if (estimate <= 0) continue;
    used += estimate;
    estimatedTokens += estimate;
    estimated = true;
  }

  return { used, real, estimatedTokens, estimated };
}

/** One session's token usage, rebuilt from its persisted transcript. */
export interface AgentUsageSession {
  id: string;
  title: string;
  /** Model the session was created with (per-role calls are recorded in the ledger). */
  model: string;
  /** Tokens spent: provider-reported usage plus re-derived estimates. */
  used: number;
  /** True when `used` contains estimates (the provider reported no usage). */
  estimated: boolean;
  updatedAt: string;
}

export interface AgentUsageTotals {
  used: number;
  /** True when at least one covered session contains estimated spend. */
  estimated: boolean;
  /**
   * Provider-reported part of `used`, summed over the covered sessions.
   * Additive field: `used === real + estimatedTokens`.
   */
  real: number;
  /** Character-estimated part of `used`, summed over the covered sessions. */
  estimatedTokens: number;
}

/**
 * Role-attributed spend from the usage ledger.
 *
 * Only roles that recorded at least one call appear: a role that never ran has
 * no cost to report, and inventing a zero entry would suggest it did.
 */
export type AgentUsageByRole = Partial<Record<AgentUsageRole, RoleUsageTotals>>;

/** One recent usage event as `GET /api/v1/agent/usage` returns it. */
export interface AgentUsageEventView {
  id: string;
  /** Chat session that paid for the call; null for a team role call. */
  sessionId: string | null;
  /** Team run that paid for the call; null for a chat turn. */
  runId: string | null;
  role: AgentUsageRole;
  model: string;
  tokens: number;
  estimated: boolean;
  /** Router task (`reason` / `critique`); null for a chat turn. */
  task: string | null;
  createdAt: string;
}

/**
 * Wire shape of `GET /api/v1/agent/usage`.
 *
 * `sessions` and `totals` are the backward-compatible transcript replay;
 * `byRole` and `events` are the role-attributed ledger view. The two totals do
 * not have to agree (the replay covers the listed sessions, the ledger covers
 * every event in scope including team runs); the review doc explains the口径.
 */
export interface AgentUsageReport {
  sessions: AgentUsageSession[];
  totals: AgentUsageTotals;
  byRole: AgentUsageByRole;
  events: AgentUsageEventView[];
}

/** The report for a caller with nothing to account (anonymous / no sessions). */
export function emptyUsageReport(): AgentUsageReport {
  return {
    sessions: [],
    totals: { used: 0, estimated: false, real: 0, estimatedTokens: 0 },
    byRole: {},
    events: [],
  };
}

/** Maps one ledger row onto the wire shape (drops internal-only columns). */
export function toUsageEventView(row: AgentUsageEventRecord): AgentUsageEventView {
  return {
    id: row.id,
    sessionId: row.sessionId,
    runId: row.runId,
    role: row.role,
    model: row.model,
    tokens: row.tokens,
    estimated: row.estimated,
    task: row.task,
    createdAt: row.createdAt,
  };
}
