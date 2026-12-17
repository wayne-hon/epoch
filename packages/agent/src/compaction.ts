import { estimateMessagesTokens, estimateTokens, summaryMessage } from "./messages";
import type { AgentMessage, CompactionOptions, Model, SummaryMessage } from "./types";

export type CompactionConfig = CompactionOptions;

export const DEFAULT_KEEP_RECENT_TOKENS = 16_000;
export const DEFAULT_RESERVE_TOKENS = 4_096;

export interface CompactionResult {
  messages: AgentMessage[];
  summary: string;
  tokensBefore: number;
  summarizedMessages: number;
}

export function shouldCompact(
  messages: readonly AgentMessage[],
  model: Model,
  config: CompactionConfig = {},
): boolean {
  const reserve = config.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
  const ceiling = model.contextWindow - reserve;
  const used = estimateMessagesTokens(messages);
  return (
    used > ceiling ||
    (config.triggerPercent !== undefined &&
      used >= Math.ceil((model.contextWindow * config.triggerPercent) / 100))
  );
}

/**
 * Finds the first kept message. Leading system messages always stay.
 *
 * The cut walks backwards until the recent window is large enough, then moves
 * left past tool results so a tool call and its result are never separated.
 */
export function findCompactionCut(
  messages: readonly AgentMessage[],
  keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS,
): number | null {
  let start = 0;
  while (start < messages.length && messages[start]?.role === "system") start += 1;

  // Do not compact a conversation that is already short.
  if (messages.length - start < 4) return null;

  let index = messages.length;
  let tokens = 0;
  while (index > start && tokens < keepRecentTokens) {
    index -= 1;
    tokens += estimateTokens(messages[index] as AgentMessage);
  }

  while (index > start && messages[index]?.role === "toolResult") {
    index -= 1;
  }

  if (index <= start) return null;
  if (messages[index]?.role === "toolResult") return null;
  return index;
}

export interface CompactMessagesInput {
  messages: readonly AgentMessage[];
  summarize: (messages: AgentMessage[], signal?: AbortSignal) => Promise<string>;
  keepRecentTokens?: number;
  signal?: AbortSignal;
}

export async function compactMessages(
  input: CompactMessagesInput,
): Promise<CompactionResult | null> {
  const { messages } = input;
  const cut = findCompactionCut(messages, input.keepRecentTokens);
  if (cut == null) return null;

  let systemEnd = 0;
  while (systemEnd < messages.length && messages[systemEnd]?.role === "system") systemEnd += 1;

  const older = messages.slice(systemEnd, cut);
  if (older.length === 0) return null;

  const summary = (await input.summarize(older, input.signal)).trim();
  if (!summary) throw new Error("Compaction summarizer returned an empty summary");

  const tokensBefore = estimateMessagesTokens(messages);
  const checkpoint: SummaryMessage = summaryMessage(summary, tokensBefore, Date.now());
  return {
    messages: [...messages.slice(0, systemEnd), checkpoint, ...messages.slice(cut)],
    summary,
    tokensBefore,
    summarizedMessages: older.length,
  };
}
