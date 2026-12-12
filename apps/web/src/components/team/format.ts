import type {
  TeamFindingCategory,
  TeamFindingSeverity,
  TeamRun,
  TeamRunResult,
  TeamRunStatus,
  TeamStage,
  TeamVerdict,
} from "@epoch/core";
import type { TranslationKey } from "@/lib/i18n";

/** API listing row: a persisted run without its (potentially large) result document. */
export type TeamRunSummary = Pick<
  TeamRun,
  "id" | "runId" | "hypothesisId" | "question" | "status" | "verdict" | "stage" | "createdAt"
>;

/** API detail payload: the summary plus the complete audited result document. */
export type TeamRunDetail = TeamRunSummary & { result: TeamRunResult };

/** The two human gates the API accepts. */
export type TeamGate = "hypothesis" | "final";

export interface TeamGateInput {
  gate: TeamGate;
  approved: boolean;
  reason: string;
}

export type BadgeTone = "neutral" | "up" | "down" | "accent" | "outline";

const STATUS_TONES: Record<TeamRunStatus, BadgeTone> = {
  completed: "up",
  halted: "accent",
  failed: "down",
};

const VERDICT_TONES: Record<TeamVerdict, BadgeTone> = {
  pass: "up",
  reject: "down",
  no_trade: "outline",
};

const SEVERITY_TONES: Record<TeamFindingSeverity, BadgeTone> = {
  high: "down",
  medium: "accent",
  low: "neutral",
};

/**
 * Maps the API's string enums onto badge tones.
 *
 * Every dynamic translation key is resolved here instead of casting at call
 * sites, so a new status/verdict/stage becomes a compile error until copy
 * exists in both dictionaries.
 */
export function statusTone(status: TeamRunStatus): BadgeTone {
  return STATUS_TONES[status];
}

export function verdictTone(verdict: TeamVerdict): BadgeTone {
  return VERDICT_TONES[verdict];
}

export function severityTone(severity: TeamFindingSeverity): BadgeTone {
  return SEVERITY_TONES[severity];
}

export function statusKey(status: TeamRunStatus): TranslationKey {
  return `team.status.${status}`;
}

export function verdictKey(verdict: TeamVerdict): TranslationKey {
  return `team.verdict.${verdict}`;
}

export function stageKey(stage: TeamStage): TranslationKey {
  return `team.stage.${stage}`;
}

export function severityKey(severity: TeamFindingSeverity): TranslationKey {
  return `team.finding.severity.${severity}`;
}

export function categoryKey(category: TeamFindingCategory): TranslationKey {
  return `team.finding.category.${category}`;
}

export function gateKey(gate: TeamGate): TranslationKey {
  return `team.gate.${gate}`;
}

/** Collapses whitespace and clips a question for the dense run list. */
export function questionSummary(question: string, maxLength = 96): string {
  const normalized = question.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Mirrors the API body schema, which types `hypothesisId` as a UUID. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}

/** Fixed-precision number for the replication metrics; missing values stay blank. */
export function decimalOrDash(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

/** Ratio (`0.12`) rendered as a percentage; missing values stay blank. */
export function percentOrDash(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}
