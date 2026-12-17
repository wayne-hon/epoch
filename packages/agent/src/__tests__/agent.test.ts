import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent } from "../agent";
import { shouldCompact } from "../compaction";
import { reduceLiveTools } from "../live-tools";
import { estimateMessagesTokens, userMessage } from "../messages";
import { defineTool } from "../tools";
import type {
  AgentEvent,
  AgentMessage,
  AssistantMessage,
  CompletionRequest,
  Model,
  StreamEvent,
  StreamFn,
  ToolResult,
} from "../types";

const model: Model = {
  provider: "test",
  id: "test-model",
  label: "Test model",
  contextWindow: 32_000,
  maxTokens: 2_048,
};

function streamFrom(
  responses: StreamEvent[][],
  onRequest?: (request: CompletionRequest) => void,
): StreamFn {
  let index = 0;
  return async function* stream(request) {
    onRequest?.(request);
    const events = responses[index] ?? [];
    index += 1;
    for (const event of events) yield event;
  };
}

function textResponse(text: string): StreamEvent[] {
  return [
    { type: "text_delta", delta: text },
    { type: "done", stopReason: "stop", usage: { input: 10, output: 5 } },
  ];
}

function toolResponse(id: string, name: string, args: Record<string, unknown>): StreamEvent[] {
  const serialized = JSON.stringify(args);
  return [
    { type: "tool_call_start", index: 0, id, name },
    { type: "tool_call_delta", index: 0, argumentsDelta: serialized },
    { type: "tool_call_end", index: 0, arguments: serialized },
    { type: "done", stopReason: "toolUse" },
  ];
}

function eventsOf(agent: Agent): AgentEvent[] {
  const events: AgentEvent[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  return events;
}

function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    content,
    provider: "test",
    model: "test-model",
    usage: { input: 0, output: 0, totalTokens: 0 },
    stopReason,
    timestamp: Date.now(),
  };
}

describe("Agent loop", () => {
  it("validates mode arguments before schema defaults and preserves explicit zero", async () => {
    const seen: number[] = [];
    const tool = defineTool({
      name: "sample",
      label: "Sample",
      description: "Sample",
      parameters: z.object({ n: z.number().min(0).default(3) }),
      execute: async ({ n }) => {
        seen.push(n);
        return { content: String(n) };
      },
    });
    const agent = new Agent({
      id: "defaults",
      model,
      systemPrompt: "test",
      tools: [
        {
          ...tool,
          defaultArgs: { n: 7 },
          execute: (input: unknown, ctx) => tool.execute(tool.parameters.parse(input), ctx),
        },
      ],
      streamFn: streamFrom([
        toolResponse("a", "sample", {}),
        toolResponse("b", "sample", { n: 0 }),
        toolResponse("c", "sample", { n: -1 }),
        textResponse("done"),
      ]),
    });
    await agent.prompt("test");
    expect(seen).toEqual([7, 0]);
  });
  it("compacts at the configured occupancy or earlier for headroom", () => {
    const messages = [userMessage("sample".repeat(100))];
    const used = estimateMessagesTokens(messages);
    const small = { ...model, contextWindow: used * 2 };
    expect(shouldCompact(messages, small, { triggerPercent: 51, reserveTokens: 1 })).toBe(false);
    expect(shouldCompact(messages, small, { triggerPercent: 50, reserveTokens: 1 })).toBe(true);
    expect(shouldCompact(messages, small, { triggerPercent: 90, reserveTokens: used + 1 })).toBe(
      true,
    );
  });
  it("streams a text response and emits the documented lifecycle", async () => {
    const agent = new Agent({
      id: "session-1",
      systemPrompt: "You are a test agent.",
      model,
      streamFn: streamFrom([textResponse("Hello world")]),
    });
    const events = eventsOf(agent);

    await agent.prompt("Hi");

    expect(agent.state.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
    ]);
    const assistant = agent.state.messages[2] as AssistantMessage;
    expect(assistant.content).toEqual([{ type: "text", text: "Hello world" }]);
    expect(assistant.stopReason).toBe("stop");
    expect(assistant.usage.input).toBe(10);

    expect(events.map((event) => event.type)).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      "message_update",
      "message_end",
      "turn_end",
      "agent_end",
    ]);
    const update = events.find((event) => event.type === "message_update");
    expect(update?.type === "message_update" && update.delta.type).toBe("text_delta");
  });

  it("executes a tool, feeds the result back and finishes with text", async () => {
    const calls: unknown[] = [];
    const echo = defineTool({
      name: "echo",
      label: "Echo",
      description: "Echo the input",
      parameters: z.object({ text: z.string() }),
      execute: async ({ text }) => {
        calls.push(text);
        return { content: `Echo: ${text}`, details: { text } };
      },
    });

    const requests: CompletionRequest[] = [];
    const agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [echo],
      streamFn: streamFrom(
        [toolResponse("call-1", "echo", { text: "hello" }), textResponse("Finished")],
        (request) => requests.push(request),
      ),
    });

    await agent.prompt("Please echo");

    expect(calls).toEqual(["hello"]);
    expect(requests[0]?.tools.map((tool) => tool.name)).toEqual(["echo"]);
    const roles = agent.state.messages.map((message) => message.role);
    expect(roles).toEqual(["system", "user", "assistant", "toolResult", "assistant"]);
    const toolResult = agent.state.messages[3];
    expect(toolResult?.role === "toolResult" && toolResult.content).toBe("Echo: hello");
    expect(
      agent.state.messages[4]?.role === "assistant" && agent.state.messages[4].content,
    ).toEqual([{ type: "text", text: "Finished" }]);

    // The second request must contain the assistant tool call and its result.
    expect(requests[1]?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
  });

  it("reports invalid tool arguments without executing the tool", async () => {
    const execute = vi.fn(async () => ({ content: "should not run" }));
    const tool = defineTool({
      name: "needs_text",
      label: "Needs text",
      description: "Requires text",
      parameters: z.object({ text: z.string() }),
      execute,
    });

    const agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [tool],
      streamFn: streamFrom([
        toolResponse("call-1", "needs_text", { wrong: true }),
        textResponse("Recovered"),
      ]),
    });

    await agent.prompt("go");

    expect(execute).not.toHaveBeenCalled();
    const result = agent.state.messages.find((message) => message.role === "toolResult");
    expect(result?.role === "toolResult" && result.isError).toBe(true);
    expect(result?.role === "toolResult" && result.content).toContain("Invalid arguments");
  });

  it("applies transformContext without mutating the stored transcript", async () => {
    let sent: CompletionRequest | undefined;
    const agent = new Agent({
      systemPrompt: "test",
      model,
      transformContext: async (messages) => [...messages, userMessage("injected context")],
      streamFn: streamFrom([textResponse("ok")], (request) => {
        sent = request;
      }),
    });

    await agent.prompt("hello");

    expect(sent?.messages.some((message) => message.content === "injected context")).toBe(true);
    expect(
      agent.state.messages.some(
        (message) => message.role === "user" && message.content === "injected context",
      ),
    ).toBe(false);
  });

  it("times out a tool and returns an error result", async () => {
    const tool = defineTool({
      name: "hang",
      label: "Hang",
      description: "Never resolves",
      parameters: z.object({}),
      execute: () => new Promise<ToolResult>(() => {}),
    });

    const agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [tool],
      toolTimeoutMs: 25,
      streamFn: streamFrom([
        toolResponse("call-1", "hang", {}),
        textResponse("Recovered from timeout"),
      ]),
    });

    await agent.prompt("go");

    const result = agent.state.messages.find((message) => message.role === "toolResult");
    expect(result?.role === "toolResult" && result.isError).toBe(true);
    expect(result?.role === "toolResult" && result.content).toContain("timed out");
    expect(agent.state.messages.at(-1)?.role).toBe("assistant");
  });

  it("runs parallel tool calls in completion order but persists source order", async () => {
    const executionOrder: string[] = [];
    const makeTool = (name: string, delayMs: number) =>
      defineTool({
        name,
        label: name,
        description: name,
        parameters: z.object({}),
        execute: async (): Promise<ToolResult> => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          executionOrder.push(name);
          return { content: `${name} done` };
        },
      });

    const agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [makeTool("slow", 30), makeTool("fast", 5)],
      streamFn: streamFrom([
        [
          { type: "tool_call_start", index: 0, id: "a", name: "slow" },
          { type: "tool_call_end", index: 0, arguments: "{}" },
          { type: "tool_call_start", index: 1, id: "b", name: "fast" },
          { type: "tool_call_end", index: 1, arguments: "{}" },
          { type: "done", stopReason: "toolUse" },
        ],
        textResponse("both done"),
      ]),
    });

    await agent.prompt("run both");

    expect(executionOrder).toEqual(["fast", "slow"]);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => message.role === "toolResult" && message.toolName)).toEqual([
      "slow",
      "fast",
    ]);
  });

  it("injects steering input after the current turn", async () => {
    let agent: Agent;
    let turn = 0;
    const tool = defineTool({
      name: "pause",
      label: "Pause",
      description: "Queue steering input",
      parameters: z.object({}),
      execute: async () => {
        agent.steer("One more thing");
        return { content: "paused" };
      },
    });

    agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [tool],
      streamFn: async function* () {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call_start", index: 0, id: "a", name: "pause" };
          yield { type: "tool_call_end", index: 0, arguments: "{}" };
          yield { type: "done", stopReason: "toolUse" };
          return;
        }
        yield { type: "text_delta", delta: "after steer" };
        yield { type: "done", stopReason: "stop" };
      },
    });

    await agent.prompt("start");

    const users = agent.state.messages.filter((message) => message.role === "user");
    expect(users.map((message) => message.role === "user" && message.content)).toEqual([
      "start",
      "One more thing",
    ]);
  });

  it("aborts an in-flight run", async () => {
    const agent = new Agent({
      systemPrompt: "test",
      model,
      streamFn: async function* (request) {
        yield { type: "text_delta", delta: "partial" };
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (request.signal?.aborted) return;
        yield { type: "text_delta", delta: "more" };
        yield { type: "done", stopReason: "stop" };
      },
    });

    const run = agent.prompt("go");
    await new Promise((resolve) => setTimeout(resolve, 10));
    agent.abort();
    await run;

    const assistant = agent.state.messages.find((message) => message.role === "assistant");
    expect(assistant?.role === "assistant" && assistant.stopReason).toBe("aborted");
  });
});

describe("Compaction", () => {
  it("replaces older messages with a summary and keeps recent turns", async () => {
    const messages: AgentMessage[] = [];
    for (let index = 0; index < 8; index += 1) {
      messages.push({
        id: crypto.randomUUID(),
        role: "user",
        content: `question ${index} ${"x".repeat(400)}`,
        timestamp: Date.now(),
      });
      messages.push(
        assistantMessage([{ type: "text", text: `answer ${index} ${"y".repeat(400)}` }]),
      );
    }

    const summarize = vi.fn(async (older: AgentMessage[]) => `summary of ${older.length} messages`);
    const agent = new Agent({
      systemPrompt: "You are a test agent.",
      model,
      messages,
      streamFn: streamFrom([]),
      summarize,
      compaction: { keepRecentTokens: 200 },
    });

    const checkpoint = await agent.compact();

    expect(summarize).toHaveBeenCalled();
    expect(checkpoint?.role).toBe("summary");
    expect(checkpoint?.summary).toContain("summary of");
    const roles = agent.state.messages.map((message) => message.role);
    expect(roles[0]).toBe("system");
    expect(roles[1]).toBe("summary");
    expect(agent.state.messages.length).toBeLessThan(messages.length);
  });

  it("does nothing when the conversation is short", async () => {
    const summarize = vi.fn(async () => "summary");
    const agent = new Agent({
      systemPrompt: "test",
      model,
      messages: [
        {
          id: crypto.randomUUID(),
          role: "user",
          content: "hi",
          timestamp: Date.now(),
        },
      ],
      streamFn: streamFrom([]),
      summarize,
    });

    expect(await agent.compact()).toBeNull();
    expect(summarize).not.toHaveBeenCalled();
  });
});

function batch(ids: string[]): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const [index, id] of ids.entries()) {
    events.push(
      { type: "tool_call_start", index, id, name: "work" },
      { type: "tool_call_end", index, arguments: "{}" },
    );
  }
  return [...events, { type: "done", stopReason: "toolUse" }];
}

describe("Agent execution safeguards", () => {
  it("limits concurrent executions without losing result order", async () => {
    let active = 0;
    let peak = 0;
    const ids = ["a", "b", "c", "d", "e"];
    const tool = defineTool({
      name: "work",
      label: "Work",
      description: "Work",
      parameters: z.object({}),
      execute: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return { content: "OK" };
      },
    });
    const agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [tool],
      maxParallelTools: 2,
      streamFn: streamFrom([batch(ids), textResponse("finished")]),
    });
    await agent.prompt("go");
    expect(peak).toBe(2);
    expect(
      agent.state.messages
        .filter((message) => message.role === "toolResult")
        .map((result) => result.toolCallId),
    ).toEqual(ids);
  });

  it.each([
    { reason: "oversized", events: batch(["a", "b", "c"]) },
    { reason: "duplicate", events: batch(["a", "a"]) },
    { reason: "interrupted", events: batch(["a"]).slice(0, -1) },
  ])("rejects a $reason batch atomically and keeps the next prompt usable", async ({ events }) => {
    const execute = vi.fn(async () => ({ content: "unexpected" }));
    const requests: CompletionRequest[] = [];
    const tool = defineTool({
      name: "work",
      label: "Work",
      description: "Work",
      parameters: z.object({}),
      execute,
    });
    const agent = new Agent({
      systemPrompt: "test",
      model,
      tools: [tool],
      maxToolCallsPerTurn: 2,
      streamFn: streamFrom([events, textResponse("ok")], (request) => requests.push(request)),
    });
    await agent.prompt("go");
    expect(execute).not.toHaveBeenCalled();
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
    });
    await agent.prompt("retry");
    expect(
      requests[1]?.messages.some(
        (message) => message.role === "assistant" && message.toolCalls?.length,
      ),
    ).toBe(false);
  });

  it("does not leak queued follow-ups or steering after a failed run", async () => {
    const agent = new Agent({
      systemPrompt: "test",
      model,
      streamFn: streamFrom([[{ type: "error", message: "failed" }], textResponse("ok")]),
    });
    const first = agent.prompt("start");
    agent.followUp("stale follow-up");
    expect(agent.hasQueuedInput()).toBe(true);
    agent.steer("stale steering");
    await first;
    expect(agent.hasQueuedInput()).toBe(false);
    await agent.prompt("next");
    expect(
      agent.state.messages
        .filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual(["start", "next"]);
  });
});

it("preserves in-flight tool snapshots until results are persisted", () => {
  const tool = { toolCallId: "t", toolName: "work" };
  const start = reduceLiveTools({}, { type: "tool_execution_start", ...tool, args: {} });
  const partial = reduceLiveTools(start, {
    type: "tool_execution_update",
    ...tool,
    partialResult: { content: "working" },
  });
  const end = reduceLiveTools(partial, {
    type: "tool_execution_end",
    ...tool,
    result: { content: "done" },
    durationMs: 4,
    isError: false,
  });
  expect(start.t?.content).toBeUndefined();
  expect(partial.t).toMatchObject({ status: "running", content: "working" });
  expect(end.t).toMatchObject({ status: "done", content: "done", durationMs: 4 });
  expect(
    reduceLiveTools(end, { type: "turn_end", message: assistantMessage([]), toolResults: [] }),
  ).toEqual({});
});

it("waits for the tool loop to finish before injecting a queued follow-up", async () => {
  const requests: CompletionRequest[] = [];
  const agent = new Agent({
    systemPrompt: "test",
    model,
    streamFn: streamFrom(
      [batch(["t"]), textResponse("first answer"), textResponse("second answer")],
      (request) => requests.push(request),
    ),
  });
  const run = agent.prompt("first");
  agent.followUp("second");
  await run;
  expect(requests.map((request) => request.messages.at(-1)?.role)).toEqual([
    "user",
    "tool",
    "user",
  ]);
  expect(requests[2]?.messages.at(-1)?.content).toBe("second");
});
