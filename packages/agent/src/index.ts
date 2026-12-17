/**
 * Epoch agent harness.
 *
 * A small, model-agnostic runtime inspired by Pi's agent core: a streaming
 * model/tool loop, an extensible event protocol, queued steering and
 * follow-ups, schema-validated tools and context compaction.
 */

export * from "./agent";
export * from "./compaction";
export * from "./live-tools";
export * from "./messages";
export { type CompleteTextResult, completeText } from "./providers/complete";
export { createMockProvider, MOCK_MODEL } from "./providers/mock";
export { createOpenAIChatProvider } from "./providers/openai";
export * from "./schemas";
export * from "./tools";
export * from "./types";
