import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAIChatProvider } from "../providers/openai";
import type { CompletionRequest, Model, StreamEvent } from "../types";

const model: Model = {
  provider: "openai",
  id: "test-model",
  label: "Test",
  contextWindow: 32_000,
  maxTokens: 2_048,
};

const request: CompletionRequest = {
  model,
  messages: [
    { role: "system", content: "You are a test." },
    { role: "user", content: "Quote AAPL" },
  ],
  tools: [
    {
      name: "get_instrument",
      description: "Get a quote",
      parameters: { type: "object", properties: { symbol: { type: "string" } } },
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAI-compatible provider", () => {
  it("parses text, tool-call deltas and usage from SSE", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Looking "}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"up AAPL."}}]}',
      "",
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_instrument","arguments":"{\\"symbol\\":"}}]}}]}',
      "",
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"AAPL\\"}"}}]},"finish_reason":"tool_calls"}]}',
      "",
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
      "",
      "data: [DONE]",
      "",
      "",
    ].join("\r\n");

    let body: unknown;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const provider = createOpenAIChatProvider({
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
    });
    const events: StreamEvent[] = [];
    for await (const event of provider(request)) events.push(event);

    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", delta: "Looking " },
      { type: "text_delta", delta: "up AAPL." },
    ]);
    expect(events.find((event) => event.type === "tool_call_start")).toMatchObject({
      id: "call_1",
      name: "get_instrument",
    });
    expect(events.find((event) => event.type === "tool_call_end")).toMatchObject({
      arguments: '{"symbol":"AAPL"}',
    });
    expect(events.find((event) => event.type === "done")).toMatchObject({
      stopReason: "toolUse",
      usage: { input: 10, output: 5, totalTokens: 15 },
    });

    const parsedBody = body as { model: string; tools: unknown[]; stream: boolean };
    expect(parsedBody.model).toBe("test-model");
    expect(parsedBody.stream).toBe(true);
    expect(parsedBody.tools).toHaveLength(1);
  });

  it("returns a typed error for a failed request", async () => {
    vi.stubGlobal("fetch", async () => new Response("upstream down", { status: 502 }));

    const provider = createOpenAIChatProvider({ apiKey: "test-key" });
    const events: StreamEvent[] = [];
    for await (const event of provider(request)) events.push(event);

    expect(events).toEqual([
      { type: "error", message: expect.stringContaining("502") as unknown as string },
    ]);
  });
});
