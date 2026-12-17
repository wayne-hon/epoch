import type { AgentEvent, JsonValue } from "./types";

export interface LiveToolRun {
  toolCallId: string;
  toolName: string;
  args: JsonValue;
  status: "running" | "done" | "error";
  content?: string;
  details?: JsonValue;
  durationMs?: number;
}

/** The server snapshot and live client must fold tool progress identically. */
export function reduceLiveTools(
  runs: Record<string, LiveToolRun>,
  event: AgentEvent,
): Record<string, LiveToolRun> {
  switch (event.type) {
    case "tool_execution_start":
      return {
        ...runs,
        [event.toolCallId]: {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          status: "running",
        },
      };
    case "tool_execution_update":
    case "tool_execution_end": {
      const current = runs[event.toolCallId];
      if (current?.status !== "running") return runs;
      const next: LiveToolRun =
        event.type === "tool_execution_update"
          ? {
              ...current,
              content: event.partialResult.content ?? current.content,
              details: event.partialResult.details ?? current.details,
            }
          : {
              ...current,
              status: event.isError ? "error" : "done",
              content: event.result.content,
              details: event.result.details,
              durationMs: event.durationMs,
            };
      return { ...runs, [event.toolCallId]: next };
    }
    case "turn_end":
    case "agent_end":
      return {};
    default:
      return runs;
  }
}
