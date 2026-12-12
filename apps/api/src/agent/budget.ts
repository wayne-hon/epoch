import type { AgentMessage, AssistantMessage } from "@epoch/agent";
import { HttpError } from "../lib/errors";

/**
 * Session-level token budget for the research agent.
 *
 * The budget is a spend guard, not an accounting ledger: it exists so a single
 * session cannot keep calling a paid model forever. The limit comes from
 * `AGENT_TOKEN_BUDGET` (0 = unlimited, the default for the demo setup) and is
 * fixed for the life of the session — a mid-session limit change would make
 * "remaining" jump around for a user who is mid-analysis.
 *
 * Charges prefer the provider-reported `usage.totalTokens`. When a provider
 * does not report usage the service falls back to a character-based estimate
 * and marks the budget with `estimated: true`, so the UI can say "spent about
 * N tokens" instead of pretending to be exact.
 */

/** Serialized budget state exposed on `GET /api/v1/agent/sessions/{id}`. */
export interface AgentBudgetView {
  /** Session token limit; 0 means unlimited. */
  limit: number;
  /** Tokens charged so far (real usage where available, estimates otherwise). */
  used: number;
  /** Tokens left, clamped at 0. `null` when the session is unlimited. */
  remaining: number | null;
  /** True once at least one charge was an estimate rather than real usage. */
  estimated: boolean;
}

export interface ChargeOptions {
  /** Mark this charge as a character-based estimate rather than real usage. */
  estimated?: boolean;
}

/** Rough English/Chinese token estimate used only when a provider omits usage. */
export const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Estimates the prompt size of a transcript in tokens.
 *
 * This is the request-side estimate for a turn that returned no usage: the
 * whole message list is sent to the model again on every turn, so charging the
 * transcript size is closer to provider billing than counting only the new
 * completion.
 */
export function estimateMessageTokens(messages: readonly AgentMessage[]): number {
  let chars = 0;
  for (const message of messages) chars += messageCharCount(message);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Characters in one message (prompt + completion side).
 *
 * Exported because the usage report (`../usage.ts`) replays the same charge
 * rule over a persisted transcript; a second counting implementation would
 * drift from the budget it is supposed to explain.
 */
export function messageCharCount(message: AgentMessage): number {
  switch (message.role) {
    case "system":
    case "user":
      return message.content.length;
    case "summary":
      return message.summary.length;
    case "toolResult":
      return message.content.length + message.toolName.length;
    case "assistant":
      return assistantCharCount(message);
    default:
      return 0;
  }
}

function assistantCharCount(message: AssistantMessage): number {
  let chars = 0;
  for (const part of message.content) {
    switch (part.type) {
      case "text":
      case "thinking":
        chars += part.text.length;
        break;
      case "toolCall":
        chars += part.name.length + JSON.stringify(part.arguments).length;
        break;
      default:
        break;
    }
  }
  return chars;
}

/**
 * Sums the provider-reported usage already persisted in a transcript.
 *
 * Used to rebuild `used` after a cold start without adding a database column:
 * assistant messages persist their `usage`, so a session that spent real tokens
 * before an API restart does not start again from zero. Estimates made in a
 * previous process are not persisted and cannot be reconstructed — documented
 * as best effort.
 */
export function tokensUsedFromMessages(messages: readonly AgentMessage[]): number {
  let used = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const total = message.usage.totalTokens;
    if (Number.isFinite(total) && total > 0) used += Math.ceil(total);
  }
  return used;
}

/**
 * Tracks token spend for one agent session.
 *
 * `charge` deliberately never throws: a run that overran its budget still has to
 * finish and persist its transcript, and an exception thrown from an event
 * listener would abort that persistence. The HTTP boundary calls
 * `assertAvailable` before accepting a new prompt, which is where the typed
 * `BUDGET_EXCEEDED` error is produced.
 */
export class TokenBudget {
  /** Session token limit; 0 means unlimited. */
  readonly limit: number;

  private usedTokens: number;
  private estimatedUsage: boolean;

  constructor(limit = 0, initialUsed = 0) {
    this.limit = normalizeCount(limit);
    this.usedTokens = normalizeCount(initialUsed);
    this.estimatedUsage = false;
  }

  get unlimited(): boolean {
    return this.limit === 0;
  }

  get used(): number {
    return this.usedTokens;
  }

  /** Tokens left; `Infinity` for an unlimited session. */
  get remaining(): number {
    if (this.unlimited) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.limit - this.usedTokens);
  }

  get estimated(): boolean {
    return this.estimatedUsage;
  }

  /** Records a charge. Non-positive/NaN amounts are ignored. */
  charge(tokens: number, options: ChargeOptions = {}): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.usedTokens += Math.ceil(tokens);
    if (options.estimated) this.estimatedUsage = true;
  }

  /**
   * Throws a typed `429 BUDGET_EXCEEDED` when the session cannot afford another
   * turn. `neededTokens` is the pre-flight reservation (1 token is enough to
   * mean "one more model call").
   */
  assertAvailable(neededTokens = 1): void {
    if (this.unlimited) return;
    if (this.remaining >= neededTokens) return;

    throw new HttpError(
      429,
      "BUDGET_EXCEEDED",
      `Token budget exhausted for this session: ${this.usedTokens} of ${this.limit} tokens used ` +
        `(remaining ${this.remaining}, requested ${neededTokens}). ` +
        "Raise AGENT_TOKEN_BUDGET or start a new session.",
      {
        limit: this.limit,
        used: this.usedTokens,
        remaining: this.remaining,
        requested: neededTokens,
      },
    );
  }

  /** JSON-ready snapshot for the session detail response. */
  snapshot(): AgentBudgetView {
    return {
      limit: this.limit,
      used: this.usedTokens,
      remaining: this.unlimited ? null : this.remaining,
      estimated: this.estimatedUsage,
    };
  }
}

function normalizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}
