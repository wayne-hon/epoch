import type { BadgeProps } from "@epoch/ui";
import type { TranslationKey } from "@/lib/i18n";
import type { AgentBudgetView, AgentUsageEvent, AgentUsageReport } from "@/lib/queries";

/**
 * Pure presentation helpers for the cost report (`/usage`).
 *
 * The page treats the API as an evolving contract: `byRole` and `events` may be
 * absent (the parallel API extension) and the totals may or may not carry a
 * measured/estimated split. Everything that interprets that contract lives here
 * so the rules are unit-testable without React.
 */

/** Badge variants the usage page maps statuses onto. */
export type UsageTone = NonNullable<BadgeProps["variant"]>;

const ROLE_KEYS: Record<string, TranslationKey> = {
  assistant: "usage.role.assistant",
  user: "usage.role.user",
  tool: "usage.role.tool",
  system: "usage.role.system",
  proposer: "usage.role.proposer",
  implementer: "usage.role.implementer",
  critic: "usage.role.critic",
  replicator: "usage.role.replicator",
  factChecker: "usage.role.factChecker",
  portfolioManager: "usage.role.portfolioManager",
  portfolio_manager: "usage.role.portfolioManager",
};

/**
 * Translation key for a role label. Unknown roles fall back to the raw API
 * string at the call site (`usage.roles.unknown` is the empty-role copy) —
 * inventing a label for a role the UI has never seen would hide the data.
 */
export function roleLabelKey(role: string): TranslationKey | null {
  return ROLE_KEYS[role] ?? null;
}

/** Badge copy for a measurement: provider-reported (`measured`) or estimated. */
export function estimateKey(estimated: boolean): TranslationKey {
  return estimated ? "usage.estimate.estimated" : "usage.estimate.measured";
}

/**
 * Tone for a measurement: measured spend is the trustworthy `up` tone, an
 * estimate stays `outline` so it never reads as a confirmed number.
 */
export function estimateTone(estimated: boolean): UsageTone {
  return estimated ? "outline" : "up";
}

/** Parses an ISO timestamp without throwing in render; `null` when unparseable. */
export function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** `1234567` → `1,234,567`; missing/invalid values stay an em dash, never 0. */
export function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

const COMPACT_UNITS: ReadonlyArray<{ limit: number; suffix: string }> = [
  { limit: 1_000_000_000, suffix: "B" },
  { limit: 1_000_000, suffix: "M" },
  { limit: 1_000, suffix: "K" },
];

/**
 * Compact token count for tight cells: `1.2K`, `12.3M`, `1.2B`.
 *
 * Kept locale-free on purpose — the compact suffix is a number-prefix, and the
 * full grouped form is available through `formatTokens` / `title`.
 */
export function compactTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  const rounded = Math.round(value);
  for (const { limit, suffix } of COMPACT_UNITS) {
    if (rounded >= limit) {
      const scaled = rounded / limit;
      return `${scaled.toFixed(scaled >= 100 ? 0 : 1)}${suffix}`;
    }
  }
  return String(rounded);
}

/** Ratio (`0.123`) → `12.3%`; missing/NaN stays an em dash instead of 0%. */
export function sharePercent(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

/** Where the measured/estimated split came from. */
export type UsageSource = "api" | "roles" | "sessions";

export interface UsageBreakdown {
  total: number;
  real: number;
  estimated: number;
  source: UsageSource;
}

/**
 * Measured vs estimated spend.
 *
 * Priority: explicit API totals → role sums → per-session `estimated` flags.
 * The session fallback is honest about its coarseness: a session is charged
 * wholly to one side (documented by `usage.totals.hint.sessions`). Role sums
 * only count when they actually carry a split, so an empty `byRole` never
 * erases a session-level total.
 *
 * When role attribution is present, `total` takes the larger of the transcript
 * replay and the attributed spend: the ledger also covers team role calls that
 * have no chat session, so a cost total must never under-report them.
 */
export function usageBreakdown(report: AgentUsageReport | null | undefined): UsageBreakdown {
  if (!report) return { total: 0, real: 0, estimated: 0, source: "sessions" };

  const roles = report.byRole ?? [];
  const roleTokens = roles.reduce((sum, row) => sum + row.tokens, 0);
  const roleReal = roles.reduce((sum, row) => sum + row.real, 0);
  const roleEstimated = roles.reduce((sum, row) => sum + row.estimated, 0);
  const total = report.totals.total > 0 ? report.totals.total : roleTokens;

  if (report.totals.real !== null && report.totals.estimatedTokens !== null) {
    return {
      total: Math.max(total, report.totals.real + report.totals.estimatedTokens),
      real: report.totals.real,
      estimated: report.totals.estimatedTokens,
      source: "api",
    };
  }
  if (roleReal + roleEstimated > 0) {
    return {
      total: Math.max(total, roleReal + roleEstimated),
      real: roleReal,
      estimated: roleEstimated,
      source: "roles",
    };
  }

  const real = report.sessions.reduce((sum, row) => sum + (row.estimated ? 0 : row.used), 0);
  const estimated = report.sessions.reduce((sum, row) => sum + (row.estimated ? row.used : 0), 0);
  return { total, real, estimated, source: "sessions" };
}

/** Translation key for the provenance hint under the totals. */
export function usageSourceKey(source: UsageSource): TranslationKey {
  if (source === "api") return "usage.totals.hint.api";
  if (source === "roles") return "usage.totals.hint.roles";
  return "usage.totals.hint.sessions";
}

/** One rendered row of the "by role" block. */
export interface UsageRoleRow {
  role: string;
  calls: number;
  tokens: number;
  real: number;
  estimated: number;
  /** `estimated / (real + estimated)`, or `null` when the role carries no tokens. */
  estimatedShare: number | null;
  /** Share of the report's attributed tokens, `0` when there are none. */
  tokenShare: number;
}

/**
 * Sorted role rows, largest spend first; `null` means attribution is not
 * available in this API deployment (rendered as 暂不可用, not as an empty table).
 */
export function roleRows(report: AgentUsageReport | null | undefined): UsageRoleRow[] | null {
  if (!report || report.byRole === null) return null;
  const totalTokens = report.byRole.reduce((sum, row) => sum + row.tokens, 0);
  return report.byRole
    .map((row) => {
      const measured = row.real + row.estimated;
      return {
        ...row,
        estimatedShare: measured > 0 ? row.estimated / measured : null,
        tokenShare: totalTokens > 0 ? row.tokens / totalTokens : 0,
      };
    })
    .sort(
      (left, right) =>
        right.tokens - left.tokens ||
        right.calls - left.calls ||
        left.role.localeCompare(right.role),
    );
}

/** Newest `limit` events (the API already sorts newest-first). */
export function recentEvents(
  events: readonly AgentUsageEvent[] | null | undefined,
  limit = 20,
): AgentUsageEvent[] {
  if (!events) return [];
  return events.slice(0, Math.max(0, Math.trunc(limit)));
}

/** Budget consumption ratio (`used / limit`), or `null` when unlimited/missing. */
export function budgetRatio(budget: AgentBudgetView | null | undefined): number | null {
  if (!budget || budget.limit <= 0) return null;
  return budget.used / budget.limit;
}

/**
 * Badge tone for the budget: unlimited is neutral, <80% is healthy, 80–100%
 * needs attention and an exhausted budget is a hard `down` state.
 */
export function budgetTone(budget: AgentBudgetView | null | undefined): UsageTone {
  const ratio = budgetRatio(budget);
  if (ratio === null) return "outline";
  if (ratio >= 1) return "down";
  if (ratio >= 0.8) return "accent";
  return "up";
}

/** `true` once the session's token budget is used up. */
export function budgetExhausted(budget: AgentBudgetView | null | undefined): boolean {
  return budgetRatio(budget) !== null && (budgetRatio(budget) ?? 0) >= 1;
}

/**
 * Copy for a failed usage read. 401 is rendered as a sign-in card and 503 means
 * the API has no agent provider; every other status keeps the generic title
 * plus the API's own message.
 */
export function usageErrorDetailKey(status: number | null): TranslationKey | null {
  if (status === 503) return "usage.error.unavailable";
  if (status === 401) return "usage.signIn.body";
  return null;
}
