import { randomUUID } from "node:crypto";
import type {
  AgentMessage,
  AssistantMessage,
  ChatMessage,
  SummaryMessage,
  SystemMessage,
  ToolResultMessage,
  UserMessage,
} from "./types";

export function createId(): string {
  return randomUUID();
}

export function systemMessage(content: string, timestamp = Date.now()): SystemMessage {
  return { id: createId(), role: "system", content, timestamp };
}

export function userMessage(content: string, timestamp = Date.now()): UserMessage {
  return { id: createId(), role: "user", content, timestamp };
}

export function toolResultMessage(input: {
  toolCallId: string;
  toolName: string;
  content: string;
  details?: ToolResultMessage["details"];
  isError?: boolean;
  durationMs?: number;
  timestamp?: number;
}): ToolResultMessage {
  return {
    id: createId(),
    role: "toolResult",
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    content: input.content,
    details: input.details,
    isError: input.isError ?? false,
    durationMs: input.durationMs,
    timestamp: input.timestamp ?? Date.now(),
  };
}

export function summaryMessage(
  summary: string,
  tokensBefore: number,
  timestamp = Date.now(),
): SummaryMessage {
  return { id: createId(), role: "summary", summary, tokensBefore, timestamp };
}

/**
 * Converts the internal transcript to provider-neutral chat messages.
 *
 * Summary messages are rendered as user-role context, matching how Pi maps its
 * compaction entries: the summary is data, not an instruction from the user.
 */
export function convertToLlm(messages: readonly AgentMessage[]): ChatMessage[] {
  const output: ChatMessage[] = [];

  for (const message of messages) {
    switch (message.role) {
      case "system":
        if (message.content.trim()) output.push({ role: "system", content: message.content });
        break;

      case "user":
        output.push({ role: "user", content: message.content });
        break;

      case "summary":
        output.push({
          role: "user",
          content: `Earlier conversation context, compacted into a summary:\n<summary>\n${message.summary}\n</summary>`,
        });
        break;

      case "assistant": {
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        const toolCalls = message.content
          .filter((part) => part.type === "toolCall")
          .map((part) => ({
            id: part.id,
            name: part.name,
            arguments: part.arguments,
          }));
        if (!text && toolCalls.length === 0) break;
        output.push({
          role: "assistant",
          content: text,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
        break;
      }

      case "toolResult":
        output.push({
          role: "tool",
          toolCallId: message.toolCallId,
          name: message.toolName,
          content: message.isError ? `Error: ${message.content}` : message.content,
        });
        break;
    }
  }

  return output;
}

/** Coarse token estimate (characters / 4), deliberately conservative. */
export function estimateTokens(message: AgentMessage): number {
  let chars = 0;

  switch (message.role) {
    case "system":
    case "user":
      chars = message.content.length;
      break;
    case "summary":
      chars = message.summary.length;
      break;
    case "assistant":
      for (const part of message.content) {
        if (part.type === "text" || part.type === "thinking") chars += part.text.length;
        else chars += part.name.length + JSON.stringify(part.arguments).length;
      }
      break;
    case "toolResult":
      chars = message.content.length;
      break;
  }

  return Math.ceil(chars / 4);
}

export function estimateMessagesTokens(messages: readonly AgentMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateTokens(message);
  return total;
}

/** Human-readable transcript used by summarizers and logs. */
export function transcriptForSummary(messages: readonly AgentMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        lines.push(`System: ${message.content}`);
        break;
      case "user":
        lines.push(`User: ${message.content}`);
        break;
      case "summary":
        lines.push(`Earlier summary: ${message.summary}`);
        break;
      case "assistant": {
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        if (text) lines.push(`Assistant: ${text}`);
        for (const part of message.content) {
          if (part.type === "toolCall") {
            lines.push(`Assistant called ${part.name}(${JSON.stringify(part.arguments)})`);
          }
        }
        break;
      }
      case "toolResult":
        lines.push(
          `Tool ${message.toolName} ${message.isError ? "failed" : "returned"}: ${message.content}`,
        );
        break;
    }
  }
  return lines.join("\n\n");
}

export function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
  return message.role === "assistant";
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} characters]`;
}
