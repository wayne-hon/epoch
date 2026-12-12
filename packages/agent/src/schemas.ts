import { z } from "zod";
import type { AgentMessage, JsonValue } from "./types";

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const base = {
  id: z.uuid(),
  timestamp: z.number().int(),
};

const usageSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});

/**
 * Builds the message union twice: a strict JSON-value variant for persistence,
 * and an OpenAPI-friendly variant.
 *
 * `zod-to-openapi` cannot render the recursive JSON schema (it recurses until
 * the stack overflows), so API documentation uses `unknown` for `details` and
 * tool arguments. The strict schema remains the storage boundary.
 */
function buildMessageSchemas(details: z.ZodType, toolArguments: z.ZodType) {
  const textContentSchema = z.object({ type: z.literal("text"), text: z.string() });
  const thinkingContentSchema = z.object({ type: z.literal("thinking"), text: z.string() });
  const toolCallContentSchema = z.object({
    type: z.literal("toolCall"),
    id: z.string(),
    name: z.string(),
    arguments: toolArguments,
    argumentsError: z.string().optional(),
  });

  return z.discriminatedUnion("role", [
    z.object({ ...base, role: z.literal("system"), content: z.string() }),
    z.object({ ...base, role: z.literal("user"), content: z.string() }),
    z.object({
      ...base,
      role: z.literal("assistant"),
      content: z.array(
        z.discriminatedUnion("type", [
          textContentSchema,
          thinkingContentSchema,
          toolCallContentSchema,
        ]),
      ),
      provider: z.string(),
      model: z.string(),
      usage: usageSchema,
      stopReason: z.enum(["pending", "stop", "toolUse", "length", "error", "aborted"]),
      errorMessage: z.string().optional(),
    }),
    z.object({
      ...base,
      role: z.literal("toolResult"),
      toolCallId: z.string(),
      toolName: z.string(),
      content: z.string(),
      details: details.optional(),
      isError: z.boolean(),
      durationMs: z.number().optional(),
    }),
    z.object({
      ...base,
      role: z.literal("summary"),
      summary: z.string(),
      tokensBefore: z.number().int().nonnegative(),
    }),
  ]);
}

/** Strict storage boundary schema (JSON values only). */
export const AgentMessageSchema = buildMessageSchemas(
  jsonValueSchema,
  z.record(z.string(), jsonValueSchema),
) as unknown as z.ZodType<AgentMessage>;

/** Response schema for OpenAPI generation; non-recursive. */
export const AgentMessageOpenAPISchema = buildMessageSchemas(
  z.unknown(),
  z.record(z.string(), z.unknown()),
);

export { jsonValueSchema };
