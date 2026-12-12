import { z } from "zod";
import type { AgentTool, ToolDeclaration } from "./types";

/**
 * Declares a tool with full inference for `execute` parameters.
 *
 * The tool's Zod schema is the single source of truth for both runtime
 * validation and the JSON Schema sent to the model.
 */
export function defineTool<TParameters extends z.ZodType>(
  tool: AgentTool<TParameters>,
): AgentTool<TParameters> {
  return tool;
}

export function toolDeclaration(tool: AgentTool): ToolDeclaration {
  const schema = z.toJSONSchema(tool.parameters, { io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: tool.name,
    description: tool.description,
    parameters: schema as unknown as ToolDeclaration["parameters"],
  };
}

export function toolDeclarations(tools: readonly AgentTool[]): ToolDeclaration[] {
  return tools.map(toolDeclaration);
}

export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "arguments";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}
