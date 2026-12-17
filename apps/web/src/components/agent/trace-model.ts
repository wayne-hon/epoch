import type { AgentMessage, AssistantMessage, JsonValue, ToolCallContent } from "@epoch/agent";
import type { LiveToolRun } from "@/lib/agent";

/**
 * 轨迹模型：把会话消息（含 assistant 的多段内容与 toolResult）摊平成一条按时间
 * 排列的事件流，供「轨迹」Tab 的泳道、列表与行内详情使用。
 *
 * 纯函数、无 React：工具调用参数、结果、耗时、错误都在事件里，便于单测与复用
 * （整页 Agent 与悬浮窗共用同一份数据）。
 */
export type TraceKind =
  | "system"
  | "summary"
  | "user"
  | "assistant"
  | "thinking"
  | "toolCall"
  | "toolResult"
  | "error";

// Tool requests originate with the model; their results belong to the tool lane.
export const traceLane = {
  user: 1,
  system: 2,
  summary: 2,
  assistant: 2,
  thinking: 2,
  error: 2,
  toolCall: 2,
  toolResult: 3,
} as const satisfies Record<TraceKind, number>;
export interface TraceItem {
  id: string;
  kind: TraceKind;
  /** Message timestamp (epoch ms); ordering is stable for equal stamps. */
  at: number;
  title: string;
  model?: string;
  tokens?: number;
  toolName?: string;
  toolCallId?: string;
  status?: "pending" | "running" | "done" | "error";
  durationMs?: number;
  /** Text body for user / assistant / thinking / summary / error items. */
  text?: string;
  /** Tool-call arguments. */
  args?: JsonValue;
  /** Tool result content. */
  content?: string;
  /** Structured tool details. */
  details?: JsonValue;
}

export function buildTrace(
  messages: readonly AgentMessage[],
  liveRuns: Record<string, LiveToolRun> = {},
  streaming: AssistantMessage | null = null,
): TraceItem[] {
  const items: TraceItem[] = [];
  const results = new Map(
    messages
      .filter((message) => message.role === "toolResult")
      .map((result) => [result.toolCallId, result]),
  );
  const index = { value: 0 };
  const push = (item: Omit<TraceItem, "id">): void => {
    index.value += 1;
    items.push({ ...item, id: `${item.kind}-${item.at}-${index.value}` });
  };

  const assistantParts = (message: AssistantMessage, prefix: string): void => {
    for (const part of message.content) {
      if (part.type === "text" && part.text.trim().length > 0) {
        push({
          kind: "assistant",
          model: message.model,
          tokens: message.usage.totalTokens,
          at: message.timestamp,
          title: part.text.trim().slice(0, 72),
          text: part.text,
        });
      } else if (part.type === "thinking" && part.text.trim().length > 0) {
        push({
          kind: "thinking",
          at: message.timestamp,
          title: part.text.trim().slice(0, 72),
          text: part.text,
        });
      } else if (part.type === "toolCall") {
        const call = part as ToolCallContent;
        const result = results.get(call.id);
        const live = liveRuns[call.id];
        push({
          kind: "toolCall",
          model: message.model,
          tokens: message.usage.totalTokens,
          at: message.timestamp,
          title: call.name,
          toolName: call.name,
          toolCallId: call.id,
          args: call.arguments,
          status: result ? (result.isError ? "error" : "done") : (live?.status ?? "pending"),
          durationMs: result?.durationMs ?? live?.durationMs,
          content: result?.content ?? live?.content,
          details: result?.details ?? live?.details,
          text: prefix || undefined,
        });
      }
    }
    if (message.errorMessage !== undefined && message.errorMessage.length > 0) {
      push({
        kind: "error",
        at: message.timestamp,
        title: message.errorMessage.slice(0, 72),
        text: message.errorMessage,
      });
    }
  };

  for (const message of messages) {
    if (message.role === "system") {
      push({ kind: "system", at: message.timestamp, title: "system", text: message.content });
    } else if (message.role === "summary") {
      push({
        kind: "summary",
        at: message.timestamp,
        title: `summary · ${message.tokensBefore} tokens`,
        text: message.summary,
      });
    } else if (message.role === "user") {
      push({
        kind: "user",
        at: message.timestamp,
        title: message.content.slice(0, 72),
        text: message.content,
      });
    } else if (message.role === "toolResult") {
      push({
        kind: "toolResult",
        at: message.timestamp,
        title: message.toolName,
        toolName: message.toolName,
        toolCallId: message.toolCallId,
        status: message.isError ? "error" : "done",
        durationMs: message.durationMs,
        content: message.content,
        details: message.details,
      });
    } else {
      assistantParts(message, "");
    }
  }

  if (streaming !== null) {
    assistantParts(streaming, "streaming");
  }

  // Live tool runs whose result has not been persisted yet still deserve a row.
  const known = new Set(
    items.filter((item) => item.toolCallId !== undefined).map((item) => item.toolCallId as string),
  );
  for (const [id, run] of Object.entries(liveRuns)) {
    if (known.has(id)) continue;
    push({
      kind: "toolCall",
      at: Date.now(),
      title: run.toolName,
      toolName: run.toolName,
      toolCallId: id,
      args: run.args,
      status: run.status,
      durationMs: run.durationMs,
      content: run.content,
      details: run.details,
    });
  }

  return items;
}

/** Human-oriented grouping used by the list header. */
export function traceCounts(items: readonly TraceItem[]): {
  total: number;
  toolCalls: number;
  errors: number;
} {
  const failedCalls = new Set(
    items
      .filter((item) => item.status === "error" && item.toolCallId)
      .map((item) => item.toolCallId),
  );
  return {
    total: items.length,
    toolCalls: items.filter((item) => item.kind === "toolCall").length,
    errors: items.filter((item) => item.kind === "error").length + failedCalls.size,
  };
}
