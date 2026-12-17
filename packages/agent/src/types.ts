import type { z } from "zod";

/** JSON-compatible value. Tool details and arguments cross the DB and HTTP boundary. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export interface TextContent {
  type: "text";
  text: string;
}

export interface ThinkingContent {
  type: "thinking";
  text: string;
}

export interface ToolCallContent {
  type: "toolCall";
  id: string;
  name: string;
  arguments: JsonObject;
  /** Set when the provider produced arguments that were not valid JSON. */
  argumentsError?: string;
}

export type AssistantContent = TextContent | ThinkingContent | ToolCallContent;

export interface MessageBase {
  id: string;
  timestamp: number;
}

export interface SystemMessage extends MessageBase {
  role: "system";
  content: string;
}

export interface UserMessage extends MessageBase {
  role: "user";
  content: string;
}

export interface AssistantMessage extends MessageBase {
  role: "assistant";
  content: AssistantContent[];
  provider: string;
  model: string;
  usage: Usage;
  stopReason: StopReason;
  errorMessage?: string;
}

export interface ToolResultMessage extends MessageBase {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: string;
  details?: JsonValue;
  isError: boolean;
  durationMs?: number;
}

/** A context checkpoint that replaces older messages in the model transcript. */
export interface SummaryMessage extends MessageBase {
  role: "summary";
  summary: string;
  tokensBefore: number;
}

export type AgentMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | SummaryMessage;

export type AgentMessageRole = AgentMessage["role"];

export type StopReason = "pending" | "stop" | "toolUse" | "length" | "error" | "aborted";

export interface Usage {
  input: number;
  output: number;
  totalTokens: number;
}

export interface Model {
  effort?: import("./workspace").Effort;
  provider: string;
  id: string;
  label: string;
  contextWindow: number;
  maxTokens: number;
}

/** Provider-neutral chat message. Adapters translate this to their wire format. */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      toolCalls?: Array<{ id: string; name: string; arguments: JsonObject }>;
    }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: JsonObject;
}

export type StreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_delta"; index: number; argumentsDelta: string }
  | { type: "tool_call_end"; index: number; arguments: string }
  | { type: "done"; stopReason: StopReason; usage?: Partial<Usage> }
  | { type: "error"; message: string };

export interface CompletionRequest {
  model: Model;
  messages: ChatMessage[];
  tools: ToolDeclaration[];
  signal?: AbortSignal;
}

export type StreamFn = (request: CompletionRequest) => AsyncIterable<StreamEvent>;

export interface ToolUpdate {
  content?: string;
  details?: JsonValue;
}

export interface ToolContext {
  sessionId: string;
  toolCallId: string;
  signal?: AbortSignal;
  onUpdate: (update: ToolUpdate) => void;
}

export interface ToolResult {
  /** Model-facing result. Truncated by the harness before it reaches the provider. */
  content: string;
  /** Structured result for the UI and logs. */
  details?: JsonValue;
  isError?: boolean;
  /** Stop the run after this tool batch when every result sets it. */
  terminate?: boolean;
}

export interface AgentTool<TParameters extends z.ZodType = z.ZodType> {
  /** Trusted tool definition only, never read from model arguments. */
  timeoutMs?: number;
  defaultArgs?: Record<string, unknown>;
  name: string;
  label: string;
  /** Chinese label for the zh UI. */
  labelZh?: string;
  description: string;
  /** Chinese description for the zh UI. */
  descriptionZh?: string;
  parameters: TParameters;
  executionMode?: "sequential" | "parallel";
  execute: (input: z.infer<TParameters>, context: ToolContext) => Promise<ToolResult> | ToolResult;
}

export type ToolExecutionMode = "sequential" | "parallel";

export interface BeforeToolCallContext {
  toolCall: ToolCallContent;
  args: unknown;
  signal?: AbortSignal;
}

export interface BeforeToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface AfterToolCallContext extends BeforeToolCallContext {
  result: ToolResult;
  isError: boolean;
}

export interface AgentState {
  readonly systemPrompt: string;
  readonly model: Model;
  readonly tools: readonly AgentTool[];
  readonly messages: readonly AgentMessage[];
  readonly isStreaming: boolean;
  readonly streamingMessage?: AssistantMessage;
  readonly pendingToolCalls: ReadonlySet<string>;
  readonly errorMessage?: string;
}

export type AssistantDelta =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_call_start"; toolCallId: string; name: string }
  | { type: "tool_call_delta"; toolCallId: string; delta: string }
  | { type: "tool_call_end"; toolCallId: string; arguments: JsonObject };

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AssistantMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; message: AssistantMessage; delta: AssistantDelta }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: JsonObject }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      partialResult: ToolUpdate;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: ToolResult;
      isError: boolean;
      durationMs: number;
    }
  | { type: "compaction_start"; reason: "auto" | "manual" }
  | {
      type: "compaction_end";
      summary: string;
      tokensBefore: number;
      messagesSummarized: number;
      messages: AgentMessage[];
    };

export type AgentEventListener = (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;

export interface CompactionOptions {
  triggerPercent?: number;
  /** Approximate number of recent tokens to keep verbatim. */
  keepRecentTokens?: number;
  /** Headroom reserved below the model context window before auto-compaction. */
  reserveTokens?: number;
}

export interface AgentOptions {
  id?: string;
  systemPrompt: string;
  model: Model;
  tools?: AgentTool[];
  messages?: AgentMessage[];
  streamFn: StreamFn;
  convertToLlm?: (messages: AgentMessage[]) => ChatMessage[];
  transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
  beforeToolCall?: (
    context: BeforeToolCallContext,
  ) => BeforeToolCallResult | undefined | Promise<BeforeToolCallResult | undefined>;
  afterToolCall?: (
    context: AfterToolCallContext,
  ) => ToolResult | undefined | Promise<ToolResult | undefined>;
  toolExecution?: ToolExecutionMode;
  /** Maximum simultaneous executions per batch. Defaults to 4. */
  maxParallelTools?: number;
  /** Reject an oversized batch before executing any call. Defaults to 32. */
  maxToolCallsPerTurn?: number;
  /** Maximum assistant turns in one run. Guards against runaway tool loops. */
  maxTurns?: number;
  /** Per-tool execution timeout. Defaults to 30 seconds. */
  toolTimeoutMs?: number;
  /** Used by `compact()` and auto-compaction. Without it compaction is unavailable. */
  summarize?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<string>;
  compaction?: CompactionOptions;
  autoCompact?: boolean;
}
