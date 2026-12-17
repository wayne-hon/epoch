import { type CompactionConfig, compactMessages, shouldCompact } from "./compaction";
import {
  createId,
  convertToLlm as defaultConvertToLlm,
  estimateMessagesTokens,
  summaryMessage,
  systemMessage,
  toolResultMessage,
  truncate,
  userMessage,
} from "./messages";
import { formatIssues, toolDeclarations } from "./tools";
import type {
  AgentEvent,
  AgentEventListener,
  AgentMessage,
  AgentOptions,
  AgentState,
  AgentTool,
  AssistantDelta,
  AssistantMessage,
  BeforeToolCallResult,
  Model,
  StreamEvent,
  SummaryMessage,
  ToolCallContent,
  ToolResult,
  ToolResultMessage,
  ToolUpdate,
  Usage,
  UserMessage,
} from "./types";

const EMPTY_USAGE: Usage = { input: 0, output: 0, totalTokens: 0 };
const MAX_TOOL_RESULT_CHARS = 16_000;

class PendingQueue {
  private messages: AgentMessage[] = [];

  enqueue(message: AgentMessage): void {
    this.messages.push(message);
  }

  hasItems(): boolean {
    return this.messages.length > 0;
  }

  drain(): AgentMessage[] {
    const drained = this.messages;
    this.messages = [];
    return drained;
  }
}

interface ActiveRun {
  promise: Promise<void>;
  resolve: () => void;
  controller: AbortController;
}

interface ToolCallState {
  content: ToolCallContent;
  rawArguments: string;
  ended: boolean;
}

interface PreparedToolCall {
  kind: "prepared";
  call: ToolCallContent;
  tool: AgentTool;
  args: unknown;
}

interface FailedToolCall {
  kind: "failed";
  call: ToolCallContent;
  result: ToolResult;
}

type Preparation = PreparedToolCall | FailedToolCall;

interface ToolOutcome {
  call: ToolCallContent;
  result: ToolResult;
  isError: boolean;
  durationMs: number;
}

/**
 * Stateful agent runtime.
 *
 * Owns the transcript, runs the model/tool loop, emits lifecycle events and
 * exposes steering, follow-up and cancellation. Providers are injected as a
 * `StreamFn`, so tests run without network access.
 */
export class Agent {
  readonly id: string;

  private model: Model;
  private compactRequested = false;

  selectModel(id: string, effort: Model["effort"] = "auto") {
    if (this.activeRun) throw new Error("Cannot change a running model");
    this.model = { ...this.model, id, effort };
  }

  requestCompaction() {
    if (!this.activeRun || !this.summarize) throw new Error("Compaction unavailable");
    this.compactRequested = true;
  }
  private readonly tools: AgentTool[];
  private readonly streamFn: AgentOptions["streamFn"];
  private readonly convertToLlm: NonNullable<AgentOptions["convertToLlm"]>;
  private readonly transformContext: AgentOptions["transformContext"];
  private readonly beforeToolCall: AgentOptions["beforeToolCall"];
  private readonly afterToolCall: AgentOptions["afterToolCall"];
  private readonly summarize: AgentOptions["summarize"];
  private readonly compaction: CompactionConfig;
  private readonly autoCompact: boolean;
  private readonly toolExecution: "sequential" | "parallel";
  private readonly maxParallelTools: number;
  private readonly maxToolCallsPerTurn: number;
  private readonly maxTurns: number;
  private readonly toolTimeoutMs: number;

  private messages: AgentMessage[];
  private isStreaming = false;
  private streamingMessage: AssistantMessage | undefined;
  private pendingToolCalls = new Set<string>();
  private errorMessage: string | undefined;

  private readonly listeners = new Set<AgentEventListener>();
  private readonly steeringQueue = new PendingQueue();
  private readonly followUpQueue = new PendingQueue();
  private activeRun: ActiveRun | undefined;

  constructor(options: AgentOptions) {
    this.id = options.id ?? createId();
    this.model = options.model;
    this.tools = options.tools ? [...options.tools] : [];
    this.streamFn = options.streamFn;
    this.convertToLlm = options.convertToLlm ?? defaultConvertToLlm;
    this.transformContext = options.transformContext;
    this.beforeToolCall = options.beforeToolCall;
    this.afterToolCall = options.afterToolCall;
    this.summarize = options.summarize;
    this.compaction = options.compaction ?? {};
    this.autoCompact = options.autoCompact ?? true;
    this.toolExecution = options.toolExecution ?? "parallel";
    this.maxParallelTools = options.maxParallelTools ?? 4;
    this.maxToolCallsPerTurn = options.maxToolCallsPerTurn ?? 32;
    for (const limit of [this.maxParallelTools, this.maxToolCallsPerTurn]) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid tool limit");
    }
    this.maxTurns = options.maxTurns ?? 8;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 30_000;

    const initial = options.messages ? [...options.messages] : [];
    if (initial[0]?.role !== "system") {
      initial.unshift(systemMessage(options.systemPrompt));
    }
    this.messages = initial;
  }

  get state(): AgentState {
    return {
      systemPrompt: this.systemPrompt,
      model: this.model,
      tools: this.tools,
      messages: this.messages,
      isStreaming: this.isStreaming,
      streamingMessage: this.streamingMessage,
      pendingToolCalls: this.pendingToolCalls,
      errorMessage: this.errorMessage,
    };
  }

  get systemPrompt(): string {
    const first = this.messages[0];
    return first?.role === "system" ? first.content : "";
  }

  get signal(): AbortSignal | undefined {
    return this.activeRun?.controller.signal;
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Start a new run with a user prompt. Rejects if a run is already active. */
  async prompt(input: string | UserMessage): Promise<void> {
    if (this.activeRun) {
      throw new Error("Agent is already running. Use steer() or followUp() to queue input.");
    }
    const message = typeof input === "string" ? userMessage(input) : input;
    await this.run([message]);
  }

  /** Resume from an existing user or tool-result tail without adding a message. */
  async continue(): Promise<void> {
    if (this.activeRun) throw new Error("Agent is already running.");
    const last = this.messages[this.messages.length - 1];
    if (!last || (last.role !== "user" && last.role !== "toolResult")) {
      throw new Error("Cannot continue: the transcript does not end with a user or tool result");
    }
    await this.run([]);
  }

  /** Queue input to inject after the current assistant turn. */
  steer(text: string): void {
    this.steeringQueue.enqueue(userMessage(text));
  }

  /** Queue input to run only after the agent would otherwise stop. */
  followUp(text: string): void {
    this.followUpQueue.enqueue(userMessage(text));
  }

  clearQueues(): void {
    this.steeringQueue.drain();
    this.followUpQueue.drain();
  }

  hasQueuedInput(): boolean {
    return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
  }

  abort(): void {
    this.activeRun?.controller.abort();
  }

  waitForIdle(): Promise<void> {
    return this.activeRun?.promise ?? Promise.resolve();
  }

  /** Cross-session-day checkpoint. Never replay previous prompts as today's instructions. */
  async rollover(summary: string) {
    if (this.activeRun || this.hasQueuedInput() || !summary.trim())
      throw Error("Cannot checkpoint this session");
    const before = this.messages;
    if (!before.some((m) => m.role === "user")) return;
    const tokensBefore = estimateMessagesTokens(before);
    const system = before.filter((m) => m.role === "system");
    const messages = [...system, summaryMessage(summary, tokensBefore)];
    await this.emit({ type: "compaction_start", reason: "manual" });
    try {
      await this.emit({
        type: "compaction_end",
        summary,
        tokensBefore,
        messagesSummarized: before.length - system.length,
        messages,
      });
    } catch (error) {
      this.messages = before;
      throw error;
    }
  }

  /** Replace older messages with a summary. Emits compaction events. */
  async compact(
    reason: "auto" | "manual" = "manual",
    signal?: AbortSignal,
  ): Promise<SummaryMessage | null> {
    if (this.activeRun && reason === "manual") {
      throw new Error("Cannot compact while the agent is running");
    }
    if (!this.summarize) throw new Error("Compaction is not configured for this agent");

    const result = await compactMessages({
      messages: this.messages,
      summarize: this.summarize,
      keepRecentTokens: this.compaction.keepRecentTokens,
      signal: signal ?? this.signal,
    });

    if (!result) return null;

    // Announce only real compactions: a no-op would leave consumers waiting for
    // a completion event that never arrives.
    await this.emit({ type: "compaction_start", reason });
    this.messages = result.messages;
    const checkpoint = result.messages.find(
      (message): message is SummaryMessage => message.role === "summary",
    );
    if (checkpoint) {
      await this.emit({
        type: "compaction_end",
        summary: result.summary,
        tokensBefore: result.tokensBefore,
        messagesSummarized: result.summarizedMessages,
        messages: result.messages,
      });
    }
    return checkpoint ?? null;
  }

  private async run(prompts: UserMessage[]): Promise<void> {
    if (this.activeRun) throw new Error("Agent is already running.");

    const controller = new AbortController();
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this.activeRun = { promise, resolve, controller };
    this.isStreaming = true;
    this.errorMessage = undefined;
    this.streamingMessage = undefined;

    try {
      await this.emit({ type: "agent_start" });
      await this.emit({ type: "turn_start" });
      for (const message of prompts) {
        await this.emitMessage(message);
      }
      await this.runLoop(controller.signal);
    } catch (error) {
      await this.emitFailure(error, controller.signal.aborted);
    } finally {
      // Queued instructions belong to this run, even after cancellation or failure.
      this.compactRequested = false;
      this.clearQueues();
      this.isStreaming = false;
      this.streamingMessage = undefined;
      this.pendingToolCalls = new Set();
      this.activeRun?.resolve();
      this.activeRun = undefined;
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    let turns = 0;

    for (;;) {
      if (signal.aborted) break;
      if (turns >= this.maxTurns) {
        throw new Error(`Agent stopped after reaching the ${this.maxTurns}-turn limit`);
      }
      turns += 1;

      if (this.autoCompact && this.summarize) {
        if (shouldCompact(this.messages, this.model, this.compaction)) {
          await this.compact("auto", signal);
        }
      }

      const message = await this.streamAssistant(signal);
      const calls = message.content.filter(
        (part): part is ToolCallContent => part.type === "toolCall",
      );

      let toolResults: ToolResultMessage[] = [];
      let terminate = false;

      if (calls.length > 0 && message.stopReason !== "error" && message.stopReason !== "aborted") {
        const batch =
          message.stopReason === "length"
            ? await this.failTruncatedToolCalls(calls)
            : await this.executeToolCalls(calls, signal);
        toolResults = batch.messages;
        terminate = batch.terminate;
      }

      await this.emit({ type: "turn_end", message, toolResults });

      if (signal.aborted || message.stopReason === "error" || message.stopReason === "aborted")
        break;

      // Compact only after every call has a result in the transcript.
      if (this.compactRequested) {
        this.compactRequested = false;
        await this.compact("auto", signal);
      }
      const steering = this.steeringQueue.drain();
      if (steering.length > 0) {
        await this.emit({ type: "turn_start" });
        for (const queued of steering) await this.emitMessage(queued);
        continue;
      }

      if (calls.length > 0 && !terminate) {
        await this.emit({ type: "turn_start" });
        continue;
      }

      const followUps = this.followUpQueue.drain();
      if (followUps.length > 0) {
        await this.emit({ type: "turn_start" });
        for (const queued of followUps) await this.emitMessage(queued);
        continue;
      }

      break;
    }

    await this.emit({ type: "agent_end", messages: [...this.messages] });
  }

  private async streamAssistant(signal: AbortSignal): Promise<AssistantMessage> {
    const message: AssistantMessage = {
      id: createId(),
      role: "assistant",
      content: [],
      provider: this.model.provider,
      model: this.model.id,
      usage: { ...EMPTY_USAGE },
      stopReason: "pending",
      timestamp: Date.now(),
    };

    const snapshot = (): AssistantMessage => ({
      ...message,
      content: message.content.map((part) => ({ ...part })),
    });
    const update = async (delta: AssistantDelta): Promise<void> => {
      this.streamingMessage = message;
      await this.emit({ type: "message_update", message: snapshot(), delta });
    };
    const start = async (): Promise<void> => {
      if (message.content.length > 0 || message.stopReason !== "pending") return;
      this.streamingMessage = message;
      await this.emit({ type: "message_start", message: snapshot() });
    };

    const toolStates = new Map<number, ToolCallState>();
    const finalizeToolCall = async (index: number): Promise<void> => {
      const state = toolStates.get(index);
      if (!state || state.ended) return;
      state.ended = true;
      const parsed = parseToolArguments(state.rawArguments);
      state.content.arguments = parsed.args;
      if (parsed.error) state.content.argumentsError = parsed.error;
      await update({
        type: "tool_call_end",
        toolCallId: state.content.id,
        arguments: parsed.args,
      });
    };

    try {
      await start();
      const contextMessages = this.transformContext
        ? await this.transformContext([...this.messages], signal)
        : this.messages;
      const requestMessages = this.convertToLlm(contextMessages);
      for await (const event of this.streamFn({
        model: this.model,
        messages: requestMessages,
        tools: toolDeclarations(this.tools),
        signal,
      })) {
        if (signal.aborted) {
          message.stopReason = "aborted";
          break;
        }
        await this.applyStreamEvent(event, message, toolStates, update, finalizeToolCall);
        if (event.type === "done" || event.type === "error") break;
      }
    } catch (error) {
      message.stopReason = signal.aborted ? "aborted" : "error";
      message.errorMessage = error instanceof Error ? error.message : String(error);
    }

    if (message.stopReason === "pending" && signal.aborted) {
      message.stopReason = "aborted";
      message.errorMessage = "Operation aborted";
    }
    if (message.stopReason === "pending") {
      message.stopReason = "error";
      message.errorMessage = "Model stream ended before completion";
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      // Never replay an orphaned tool call without a corresponding tool result.
      message.content = message.content.filter((part) => part.type !== "toolCall");
    } else {
      for (const index of toolStates.keys()) await finalizeToolCall(index);
    }
    if (message.stopReason === "stop" && hasToolCalls(message)) {
      message.stopReason = "toolUse";
    }
    if (message.stopReason === "toolUse" && !hasToolCalls(message)) {
      message.stopReason = "stop";
    }

    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      await start();
    }
    this.streamingMessage = undefined;
    await this.emit({ type: "message_end", message: snapshot() });
    return message;
  }

  private async applyStreamEvent(
    event: StreamEvent,
    message: AssistantMessage,
    toolStates: Map<number, ToolCallState>,
    update: (delta: AssistantDelta) => Promise<void>,
    finalizeToolCall: (index: number) => Promise<void>,
  ): Promise<void> {
    switch (event.type) {
      case "text_delta": {
        const last = message.content[message.content.length - 1];
        if (last?.type === "text") last.text += event.delta;
        else message.content.push({ type: "text", text: event.delta });
        await update({ type: "text_delta", delta: event.delta });
        break;
      }

      case "thinking_delta": {
        const last = message.content[message.content.length - 1];
        if (last?.type === "thinking") last.text += event.delta;
        else message.content.push({ type: "thinking", text: event.delta });
        await update({ type: "thinking_delta", delta: event.delta });
        break;
      }

      case "tool_call_start": {
        if (toolStates.size >= this.maxToolCallsPerTurn) {
          throw new Error(`Tool call limit exceeded (${this.maxToolCallsPerTurn})`);
        }
        if (
          !event.id.trim() ||
          !event.name.trim() ||
          toolStates.has(event.index) ||
          [...toolStates.values()].some((state) => state.content.id === event.id)
        ) {
          throw new Error("Invalid or duplicate tool call");
        }
        const content: ToolCallContent = {
          type: "toolCall",
          id: event.id,
          name: event.name,
          arguments: {},
        };
        message.content.push(content);
        toolStates.set(event.index, { content, rawArguments: "", ended: false });
        await update({
          type: "tool_call_start",
          toolCallId: event.id,
          name: event.name,
        });
        break;
      }

      case "tool_call_delta": {
        const state = toolStates.get(event.index);
        if (!state || state.ended) throw new Error("Unexpected tool call fragment");
        state.rawArguments += event.argumentsDelta;
        await update({
          type: "tool_call_delta",
          toolCallId: state.content.id,
          delta: event.argumentsDelta,
        });
        break;
      }

      case "tool_call_end": {
        const state = toolStates.get(event.index);
        if (!state || state.ended) throw new Error("Unexpected tool call fragment");
        state.rawArguments = event.arguments || state.rawArguments;
        await finalizeToolCall(event.index);
        break;
      }

      case "done": {
        message.stopReason = event.stopReason;
        message.usage = {
          input: event.usage?.input ?? 0,
          output: event.usage?.output ?? 0,
          totalTokens:
            event.usage?.totalTokens ?? (event.usage?.input ?? 0) + (event.usage?.output ?? 0),
        };
        break;
      }

      case "error": {
        message.stopReason = "error";
        message.errorMessage = event.message;
        break;
      }
    }
  }

  /**
   * Tool calls in a response truncated by the output limit may carry silent
   * partial arguments. Fail them all instead of executing corrupt input.
   */
  private async failTruncatedToolCalls(
    calls: ToolCallContent[],
  ): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
    const outcomes: ToolOutcome[] = [];
    for (const call of calls) {
      await this.emit({
        type: "tool_execution_start",
        toolCallId: call.id,
        toolName: call.name,
        args: call.arguments,
      });
      const outcome: ToolOutcome = {
        call,
        result: {
          content: `Tool call "${call.name}" was not executed because the model hit its output limit. Re-issue it with complete arguments.`,
          isError: true,
        },
        isError: true,
        durationMs: 0,
      };
      await this.emitToolEnd(outcome);
      outcomes.push(outcome);
    }
    return this.appendToolResults(outcomes);
  }

  private async executeToolCalls(
    calls: ToolCallContent[],
    signal: AbortSignal,
  ): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
    const sequential =
      this.toolExecution === "sequential" ||
      calls.some(
        (call) =>
          this.tools.find((tool) => tool.name === call.name)?.executionMode === "sequential",
      );

    if (sequential) {
      const outcomes: ToolOutcome[] = [];
      for (const call of calls) {
        await this.emit({
          type: "tool_execution_start",
          toolCallId: call.id,
          toolName: call.name,
          args: call.arguments,
        });
        const preparation = await this.prepareToolCall(call, signal);
        const outcome =
          preparation.kind === "failed"
            ? this.outcomeFromFailure(preparation)
            : await this.executePreparedToolCall(preparation, signal);
        await this.emitToolEnd(outcome);
        outcomes.push(outcome);
      }
      return this.appendToolResults(outcomes);
    }

    // Check permissions serially. A queued tool should not appear to be running
    // until it acquires a worker slot. Results are persisted in source order.
    const preparations: Preparation[] = [];
    for (const call of calls) preparations.push(await this.prepareToolCall(call, signal));
    const ordered: ToolOutcome[] = [];
    let next = 0;
    const worker = async () => {
      while (next < preparations.length) {
        const index = next++;
        const preparation = preparations[index]!;
        const { call } = preparation;
        await this.emit({
          type: "tool_execution_start",
          toolCallId: call.id,
          toolName: call.name,
          args: call.arguments,
        });
        const outcome =
          preparation.kind === "failed"
            ? this.outcomeFromFailure(preparation)
            : await this.executePreparedToolCall(preparation, signal);
        await this.emitToolEnd(outcome);
        ordered[index] = outcome;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.maxParallelTools, preparations.length) }, worker),
    );
    return this.appendToolResults(ordered);
  }

  private async prepareToolCall(call: ToolCallContent, signal: AbortSignal): Promise<Preparation> {
    if (signal.aborted) {
      return { kind: "failed", call, result: { content: "Operation aborted", isError: true } };
    }

    const tool = this.tools.find((candidate) => candidate.name === call.name);
    if (!tool) {
      return {
        kind: "failed",
        call,
        result: { content: `Tool "${call.name}" is not available`, isError: true },
      };
    }

    if (call.argumentsError) {
      return {
        kind: "failed",
        call,
        result: {
          content: `Invalid arguments for ${call.name}: ${call.argumentsError}`,
          isError: true,
        },
      };
    }

    const parsed = tool.parameters.safeParse(
      tool.defaultArgs ? { ...tool.defaultArgs, ...call.arguments } : call.arguments,
    );
    if (!parsed.success) {
      return {
        kind: "failed",
        call,
        result: {
          content: `Invalid arguments for ${call.name}: ${formatIssues(parsed.error)}`,
          isError: true,
        },
      };
    }

    let hookResult: BeforeToolCallResult | undefined;
    if (this.beforeToolCall) {
      try {
        hookResult = await this.beforeToolCall({
          toolCall: call,
          args: parsed.data,
          signal,
        });
      } catch (error) {
        return {
          kind: "failed",
          call,
          result: {
            content: `Tool permission check failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            isError: true,
          },
        };
      }
    }

    if (hookResult?.block) {
      return {
        kind: "failed",
        call,
        result: { content: hookResult.reason ?? "Tool execution was blocked", isError: true },
      };
    }

    return { kind: "prepared", call, tool, args: parsed.data };
  }

  private async executePreparedToolCall(
    preparation: PreparedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const started = performance.now();
    let acceptingUpdates = true;
    const updates: Promise<void>[] = [];
    const timeoutMs = preparation.tool.timeoutMs ?? this.toolTimeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const timeoutError = new Error(`Tool ${preparation.call.name} timed out after ${timeoutMs}ms`);
    const combined = AbortSignal.any([signal, timeout]);

    const onUpdate = (update: ToolUpdate): void => {
      if (!acceptingUpdates) return;
      updates.push(
        this.emit({
          type: "tool_execution_update",
          toolCallId: preparation.call.id,
          toolName: preparation.call.name,
          partialResult: update,
        }),
      );
    };

    let result: ToolResult;
    try {
      if (combined.aborted) {
        throw signal.aborted ? new Error("Operation aborted") : timeoutError;
      }

      const timeoutPromise = new Promise<never>((_, reject) => {
        combined.addEventListener(
          "abort",
          () => reject(signal.aborted ? new Error("Operation aborted") : timeoutError),
          { once: true },
        );
      });

      result = await Promise.race([
        preparation.tool.execute(preparation.args, {
          sessionId: this.id,
          toolCallId: preparation.call.id,
          signal: combined,
          onUpdate,
        }),
        timeoutPromise,
      ]);
    } catch (error) {
      result = {
        content: combined.aborted
          ? signal.aborted
            ? "Operation aborted"
            : timeoutError.message
          : error instanceof Error
            ? error.message
            : String(error),
        isError: true,
      };
    } finally {
      acceptingUpdates = false;
      await Promise.all(updates);
    }

    let isError = result.isError === true;
    if (this.afterToolCall) {
      try {
        const overridden = await this.afterToolCall({
          toolCall: preparation.call,
          args: preparation.args,
          result,
          isError,
          signal,
        });
        if (overridden) {
          result = overridden;
          isError = overridden.isError === true;
        }
      } catch (error) {
        result = {
          content: `Tool post-processing failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          isError: true,
        };
        isError = true;
      }
    }

    result = {
      ...result,
      content: truncate(result.content, MAX_TOOL_RESULT_CHARS),
    };

    return {
      call: preparation.call,
      result,
      isError,
      durationMs: Math.round(performance.now() - started),
    };
  }

  private outcomeFromFailure(failure: FailedToolCall): ToolOutcome {
    return {
      call: failure.call,
      result: failure.result,
      isError: true,
      durationMs: 0,
    };
  }

  private async emitToolEnd(outcome: ToolOutcome): Promise<void> {
    await this.emit({
      type: "tool_execution_end",
      toolCallId: outcome.call.id,
      toolName: outcome.call.name,
      result: outcome.result,
      isError: outcome.isError,
      durationMs: outcome.durationMs,
    });
  }

  private async appendToolResults(
    outcomes: ToolOutcome[],
  ): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
    const messages: ToolResultMessage[] = [];
    for (const outcome of outcomes) {
      const message = toolResultMessage({
        toolCallId: outcome.call.id,
        toolName: outcome.call.name,
        content: outcome.result.content,
        details: outcome.result.details,
        isError: outcome.isError,
        durationMs: outcome.durationMs,
      });
      messages.push(message);
      await this.emitMessage(message);
    }
    return {
      messages,
      terminate:
        outcomes.length > 0 && outcomes.every((outcome) => outcome.result.terminate === true),
    };
  }

  private async emitMessage(message: AgentMessage): Promise<void> {
    await this.emit({ type: "message_start", message });
    await this.emit({ type: "message_end", message });
  }

  private async emitFailure(error: unknown, aborted: boolean): Promise<void> {
    const message: AssistantMessage = {
      id: createId(),
      role: "assistant",
      content: [],
      provider: this.model.provider,
      model: this.model.id,
      usage: { ...EMPTY_USAGE },
      stopReason: aborted ? "aborted" : "error",
      errorMessage: aborted
        ? "Operation aborted"
        : error instanceof Error
          ? error.message
          : String(error),
      timestamp: Date.now(),
    };
    this.errorMessage = message.errorMessage;
    await this.emit({ type: "message_start", message });
    await this.emit({ type: "message_end", message });
    await this.emit({ type: "turn_end", message, toolResults: [] });
    await this.emit({ type: "agent_end", messages: [...this.messages] });
  }

  private async emit(event: AgentEvent): Promise<void> {
    this.applyState(event);
    const signal = this.activeRun?.controller.signal ?? new AbortController().signal;
    for (const listener of this.listeners) {
      await listener(event, signal);
    }
  }

  private applyState(event: AgentEvent): void {
    switch (event.type) {
      case "message_start":
        if (event.message.role === "assistant") this.streamingMessage = event.message;
        break;
      case "message_update":
        this.streamingMessage = event.message;
        break;
      case "message_end":
        if (event.message.role === "assistant") this.streamingMessage = undefined;
        this.messages.push(event.message);
        break;
      case "tool_execution_start": {
        const pending = new Set(this.pendingToolCalls);
        pending.add(event.toolCallId);
        this.pendingToolCalls = pending;
        break;
      }
      case "tool_execution_end": {
        const pending = new Set(this.pendingToolCalls);
        pending.delete(event.toolCallId);
        this.pendingToolCalls = pending;
        break;
      }
      case "turn_end":
        if (event.message.errorMessage) this.errorMessage = event.message.errorMessage;
        break;
      case "compaction_end":
        this.messages = [...event.messages];
        break;
      case "agent_end":
        this.streamingMessage = undefined;
        break;
    }
  }
}

function hasToolCalls(message: AssistantMessage): boolean {
  return message.content.some((part) => part.type === "toolCall");
}

function parseToolArguments(raw: string): {
  args: ToolCallContent["arguments"];
  error?: string;
} {
  if (!raw.trim()) return { args: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { args: {}, error: "Tool arguments must be a JSON object" };
    }
    return { args: parsed as ToolCallContent["arguments"] };
  } catch (error) {
    return {
      args: {},
      error: `Tool arguments were not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export type { AgentOptions, AgentState } from "./types";
