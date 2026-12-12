import type { AgentMessage, AssistantMessage, ToolResultMessage } from "@epoch/agent";
import { describe, expect, it } from "vitest";
import { buildTrace, traceCounts } from "./trace-model";

function user(id: string, at: number, content: string): AgentMessage {
  return { id, timestamp: at, role: "user", content };
}

function assistant(at: number, content: AssistantMessage["content"]): AssistantMessage {
  return {
    id: `a-${at}`,
    timestamp: at,
    role: "assistant",
    content,
    provider: "mock",
    model: "mock",
    usage: { input: 0, output: 0, totalTokens: 0 },
    stopReason: "toolUse",
  };
}

function toolResult(id: string, at: number, callId: string, content: string): ToolResultMessage {
  return {
    id,
    timestamp: at,
    role: "toolResult",
    toolCallId: callId,
    toolName: "get_candles",
    content,
    isError: false,
    durationMs: 42,
  };
}

describe("buildTrace", () => {
  it("flattens messages into ordered events with tool args and results", () => {
    const events = buildTrace(
      [
        user("u1", 1_000, "看看中石油"),
        assistant(2_000, [
          { type: "text", text: "先拉一下 K 线" },
          {
            type: "toolCall",
            id: "call-1",
            name: "get_candles",
            arguments: { symbol: "601857.SH" },
          },
        ]),
        toolResult("r1", 3_000, "call-1", "ok"),
      ],
      {
        "call-1": {
          toolCallId: "call-1",
          toolName: "get_candles",
          args: { symbol: "601857.SH" },
          status: "done",
        },
      },
      null,
    );
    expect(events.map((event) => event.kind)).toEqual([
      "user",
      "assistant",
      "toolCall",
      "toolResult",
    ]);
    expect(events[2]?.args).toEqual({ symbol: "601857.SH" });
    expect(events[3]?.durationMs).toBe(42);
    expect(traceCounts(events)).toEqual({ total: 4, toolCalls: 1, errors: 0 });
  });

  it("keeps thinking, summaries and errors as their own events", () => {
    const events = buildTrace(
      [
        { id: "s1", timestamp: 1, role: "system", content: "sys" },
        { id: "m1", timestamp: 2, role: "summary", summary: "前半段摘要", tokensBefore: 100 },
        assistant(3, [
          { type: "thinking", text: "先判断趋势" },
          { type: "text", text: "" },
        ]),
        { ...assistant(4, []), errorMessage: "upstream timeout" },
      ],
      {},
      null,
    );
    expect(events.map((event) => event.kind)).toEqual(["system", "summary", "thinking", "error"]);
    expect(traceCounts(events).errors).toBe(1);
  });

  it("shows an in-flight streaming assistant and pending live runs", () => {
    const streaming: AssistantMessage = {
      id: "s",
      timestamp: 5,
      role: "assistant",
      content: [{ type: "text", text: "正在生成..." }],
      provider: "mock",
      model: "mock",
      usage: { input: 0, output: 0, totalTokens: 0 },
      stopReason: "pending",
    };
    const events = buildTrace([], {}, streaming);
    expect(events.map((event) => event.kind)).toEqual(["assistant"]);
    const withRun = buildTrace(
      [],
      { "call-9": { toolCallId: "call-9", toolName: "run_backtest", args: {}, status: "running" } },
      null,
    );
    expect(withRun[0]?.kind).toBe("toolCall");
    expect(withRun[0]?.status).toBe("running");
  });

  it("marks error tool results and assistant errors", () => {
    const failed: ToolResultMessage = {
      id: "r2",
      timestamp: 9,
      role: "toolResult",
      toolCallId: "call-2",
      toolName: "run_backtest",
      content: "boom",
      isError: true,
    };
    expect(buildTrace([failed], {}, null)[0]?.status).toBe("error");
  });
});
