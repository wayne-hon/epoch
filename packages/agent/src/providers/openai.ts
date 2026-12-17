import type { ChatMessage, CompletionRequest, Model, StreamEvent, StreamFn, Usage } from "../types";

export interface OpenAIChatProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  temperature?: number;
  /** Some OpenAI-compatible servers reject `stream_options`. */
  includeUsage?: boolean;
  timeoutMs?: number;
}

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChunk {
  error?: { message?: string };
  choices?: Array<{
    index?: number;
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAIToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

interface ToolCallState {
  id: string;
  name: string;
  started: boolean;
  ended: boolean;
  arguments: string;
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "assistant": {
      const toolCalls = message.toolCalls?.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
      return {
        role: "assistant",
        content: message.content || null,
        ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      };
    }
    case "tool":
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content,
      };
  }
}

/**
 * OpenAI Chat Completions adapter, including the tool-call delta protocol.
 *
 * This is deliberately a thin `StreamFn`: it does not retry, fall back or
 * interpret tool arguments. The harness owns those decisions.
 */
export function createOpenAIChatProvider(options: OpenAIChatProviderOptions = {}): StreamFn {
  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const includeUsage = options.includeUsage ?? true;
  const timeoutMs = options.timeoutMs ?? 120_000;

  return async function* stream(request: CompletionRequest): AsyncGenerator<StreamEvent> {
    const effort = request.model.effort !== "auto" ? request.model.effort : undefined;
    const body: Record<string, unknown> = {
      ...(effort ? { reasoning_effort: effort } : {}),
      model: request.model.id,
      messages: request.messages.map(toWireMessage),
      stream: true,
      ...(request.model.maxTokens > 0
        ? { [effort ? "max_completion_tokens" : "max_tokens"]: request.model.maxTokens }
        : {}),
      ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
            tool_choice: "auto",
          }
        : {}),
      ...(effort || options.temperature === undefined ? {} : { temperature: options.temperature }),
    };

    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...options.headers,
    };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      yield {
        type: "error",
        message: timeout.aborted
          ? `Model request timed out after ${timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : String(error),
      };
      return;
    }

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      yield {
        type: "error",
        message: `Model request failed (${response.status}): ${detail.slice(0, 800)}`,
      };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const toolStates = new Map<number, ToolCallState>();
    let buffer = "";
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    let done = false;

    try {
      while (!done) {
        const { done: streamDone, value } = await reader.read();
        // A CRLF pair can straddle reads. Normalize after joining, not per chunk.
        buffer += decoder.decode(value, { stream: !streamDone });
        if (streamDone) buffer += "\n\n";
        buffer = buffer.replace(/\r\n/g, "\n");

        let separator = buffer.indexOf("\n\n");
        while (separator >= 0) {
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          separator = buffer.indexOf("\n\n");

          const payload = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");

          if (!payload) continue;
          if (payload === "[DONE]") {
            done = true;
            break;
          }

          const chunk = JSON.parse(payload) as OpenAIChunk;
          if (chunk.error)
            throw new Error(chunk.error.message?.slice(0, 800) || "Model stream failed");
          if (chunk.usage) {
            usage = {
              input: chunk.usage.prompt_tokens ?? 0,
              output: chunk.usage.completion_tokens ?? 0,
              totalTokens:
                chunk.usage.total_tokens ??
                (chunk.usage.prompt_tokens ?? 0) + (chunk.usage.completion_tokens ?? 0),
            };
          }

          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;

          const delta = choice.delta;
          if (delta?.reasoning ?? delta?.reasoning_content) {
            yield {
              type: "thinking_delta",
              delta: delta.reasoning ?? delta.reasoning_content ?? "",
            };
          }
          if (typeof delta?.content === "string" && delta.content.length > 0) {
            yield { type: "text_delta", delta: delta.content };
          }

          for (const toolCall of delta?.tool_calls ?? []) {
            const index = toolCall.index ?? 0;
            let state = toolStates.get(index);
            if (!state) {
              state = {
                id: toolCall.id ?? `call_${index}`,
                name: toolCall.function?.name ?? "",
                started: false,
                ended: false,
                arguments: "",
              };
              toolStates.set(index, state);
            }
            if (toolCall.id) state.id = toolCall.id;
            if (toolCall.function?.name) state.name = toolCall.function.name;

            if (!state.started && state.name) {
              state.started = true;
              yield {
                type: "tool_call_start",
                index,
                id: state.id,
                name: state.name,
              };
            }
            if (toolCall.function?.arguments) {
              state.arguments += toolCall.function.arguments;
              if (!state.started) continue;
              yield {
                type: "tool_call_delta",
                index,
                argumentsDelta: toolCall.function.arguments,
              };
            }
          }
        }
        if (streamDone) break;
      }
      if (!done && !finishReason) throw new Error("Model stream ended before completion");
      if (finishReason && !["stop", "tool_calls", "length"].includes(finishReason)) {
        throw new Error(`Model stopped unexpectedly: ${finishReason}`);
      }
      if ([...toolStates.values()].some((state) => !state.started)) {
        throw new Error("Model returned an incomplete tool name");
      }
    } catch (error) {
      yield {
        type: "error",
        message:
          timeout.aborted && !request.signal?.aborted
            ? `Model response timed out after ${timeoutMs}ms`
            : error instanceof Error
              ? error.message
              : String(error),
      };
      return;
    } finally {
      // Also release the upstream stream when the harness stops consuming early.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    for (const [index, state] of toolStates) {
      if (!state.started || state.ended) continue;
      state.ended = true;
      yield { type: "tool_call_end", index, arguments: state.arguments };
    }

    yield {
      type: "done",
      stopReason: mapFinishReason(finishReason, toolStates.size > 0),
      usage,
    };
  };
}

function mapFinishReason(
  reason: string | undefined,
  hasToolCalls: boolean,
): "stop" | "length" | "toolUse" {
  if (reason === "length") return "length";
  if (hasToolCalls || reason === "tool_calls") return "toolUse";
  return "stop";
}

export type { Model };
