import {
  type AgentMessage,
  completeText,
  createMockProvider,
  createOpenAIChatProvider,
  MOCK_MODEL,
  type Model,
  type StreamFn,
  transcriptForSummary,
} from "@epoch/agent";
import { DEMO_UNIVERSE } from "@epoch/core";
import type { Env } from "../env";
import { isModelRoutingEnabled, type ModelRoutingConfig, resolveRoutedModel } from "./router";

export interface AgentProviderRuntime {
  kind: "mock" | "openai";
  label: string;
  model: Model;
  streamFn: StreamFn;
  summarize: (messages: AgentMessage[], signal?: AbortSignal) => Promise<string>;
  /**
   * Model id compaction/summary calls use. Differs from `model.id` only when
   * `AGENT_MODEL_ROUTING=on` and `AGENT_FAST_MODEL` is configured.
   */
  summarizeModel?: string;
}

export interface AgentProviderOptions {
  /**
   * Model routing configuration. Defaults to reading `AGENT_MODEL_ROUTING` from
   * the process environment (the parsed `Env` already validates the model ids).
   */
  routing?: ModelRoutingConfig;
}

/**
 * Pure: which model a compaction/summary call should use.
 *
 * Summarization is the mechanical, high-volume task in the router catalog, so an
 * enabled rollout sends it to the fast tier; otherwise the provider's own model
 * is kept, which is the pre-routing behaviour.
 */
export function summarizeModelFor(model: Model, routing: ModelRoutingConfig): Model {
  const route = resolveRoutedModel({
    task: "summarize",
    env: {
      AGENT_MODEL: model.id,
      AGENT_FAST_MODEL: routing.env.AGENT_FAST_MODEL,
      AGENT_DEEP_MODEL: routing.env.AGENT_DEEP_MODEL,
    },
    enabled: routing.enabled,
  });
  if (route.model === model.id) return model;
  // Same provider/window/limits; only the model id and label change. A tier id
  // is assumed to share the base deployment's transport configuration.
  return { ...model, id: route.model, label: route.model };
}

const SUMMARY_SYSTEM_PROMPT = `You compress a market-analysis conversation into a compact context checkpoint for another model.

Preserve exact tickers, prices, dates, indicator values, backtest metrics and user constraints. Do not invent data.
Use this format, keeping each section concise:

## Goal
## Symbols & Data Reviewed
## Findings
## Decisions & Constraints
## Open Questions`;

/**
 * Builds the model runtime from environment configuration.
 *
 * The default is a deterministic mock so the harness is fully runnable without
 * an API key. Set AGENT_PROVIDER=openai for a real model.
 */
export function createAgentProvider(
  env: Env,
  options: AgentProviderOptions = {},
): AgentProviderRuntime {
  // `Env` validates FAST/DEEP model ids; only the rollout switch has to come
  // from `process.env` because it is an agent-module concern, not an env-schema
  // one (the switch is documented in docs/subsystems/model-routing.md).
  const routing: ModelRoutingConfig = options.routing ?? {
    enabled: isModelRoutingEnabled(process.env.AGENT_MODEL_ROUTING),
    env: {
      AGENT_MODEL: env.AGENT_MODEL,
      AGENT_FAST_MODEL: env.AGENT_FAST_MODEL,
      AGENT_DEEP_MODEL: env.AGENT_DEEP_MODEL,
    },
  };

  if (env.AGENT_PROVIDER === "openai") {
    if (!env.AGENT_API_KEY) {
      throw new Error("AGENT_API_KEY is required when AGENT_PROVIDER=openai");
    }
    const model: Model = {
      provider: "openai",
      id: env.AGENT_MODEL,
      label: env.AGENT_MODEL,
      contextWindow: env.AGENT_CONTEXT_WINDOW,
      maxTokens: env.AGENT_MAX_TOKENS,
    };
    const summaryModel = summarizeModelFor(model, routing);
    const streamFn = createOpenAIChatProvider({
      apiKey: env.AGENT_API_KEY,
      baseUrl: env.AGENT_BASE_URL,
      temperature: env.AGENT_TEMPERATURE,
    });

    return {
      kind: "openai",
      label: model.label,
      model,
      streamFn,
      summarizeModel: summaryModel.id,
      summarize: async (messages, signal) => {
        const transcript = transcriptForSummary(messages);
        // Keep the summarization request inside the model context window even
        // when the transcript being replaced is already at the limit.
        const maxChars = Math.min(120_000, Math.max(8_000, summaryModel.contextWindow * 2));
        const content =
          transcript.length <= maxChars
            ? transcript
            : `[earlier messages truncated]\n${transcript.slice(-maxChars)}`;
        const result = await completeText(streamFn, {
          model: summaryModel,
          messages: [
            { role: "system", content: SUMMARY_SYSTEM_PROMPT },
            { role: "user", content },
          ],
          tools: [],
          signal,
        });
        if (result.stopReason === "length") {
          throw new Error("Compaction summary hit the model output limit and is incomplete");
        }
        return result.text;
      },
    };
  }

  const streamFn = createMockProvider({
    symbols: DEMO_UNIVERSE.map((instrument) => instrument.symbol),
    defaultMarket: env.AGENT_DEFAULT_MARKET,
    aliases: {
      茅台: "600519.SH",
      贵州茅台: "600519.SH",
      五粮液: "000858.SZ",
      宁德时代: "300750.SZ",
      宁德: "300750.SZ",
      比亚迪: "002594.SZ",
      平安银行: "000001.SZ",
      招商银行: "600036.SH",
      中国平安: "601318.SH",
      腾讯: "0700.HK",
      阿里: "9988.HK",
      美团: "3690.HK",
      比特币: "BTC-USD",
      以太坊: "ETH-USD",
    },
  });
  return {
    kind: "mock",
    label: MOCK_MODEL.label,
    model: MOCK_MODEL,
    streamFn,
    // The demo summarizer is deterministic text, not a model call; the id is
    // still reported so deployment logs show one consistent field.
    summarizeModel: MOCK_MODEL.id,
    summarize: async (messages) => summarizeForDemo(messages),
  };
}

/** Deterministic fallback summary: no model call, no invented numbers. */
function summarizeForDemo(messages: readonly AgentMessage[]): string {
  const questions = messages
    .filter((message) => message.role === "user")
    .map((message) => (message.role === "user" ? message.content.trim() : ""))
    .filter(Boolean)
    .slice(-4);
  const tools = new Set(
    messages
      .filter((message) => message.role === "toolResult")
      .map((message) => (message.role === "toolResult" ? message.toolName : "")),
  );

  return [
    `Demo checkpoint covering ${messages.length} earlier messages.`,
    questions.length > 0 ? `User requests: ${questions.join(" | ")}` : "",
    tools.size > 0 ? `Tools used: ${[...tools].join(", ")}.` : "",
    "Specific numeric results were omitted; re-run a market tool when exact values are needed.",
  ]
    .filter(Boolean)
    .join("\n");
}
