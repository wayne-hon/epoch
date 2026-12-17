import { createRoute, z } from "@hono/zod-openapi";
import { jsonContent } from "../shared";
import type { ApiApp, Schema } from "../types";
import { requireService, requireUserId } from "./shared";

/**
 * Expert-mode presets: built-ins + the signed-in user's custom modes.
 * The session's presetId fixes the tool allowlist and system-prompt addendum.
 */
const PresetSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  systemPrompt: z.string(),
  model: z.string().nullable().optional(),
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  mcpServers: z.array(z.string()),
  toolDefaults: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  builtin: z.boolean(),
});

const PresetBodySchema = z.object({
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().max(200).optional(),
  systemPrompt: z.string().trim().max(4_000).optional(),
  model: z.string().trim().max(120).nullable().optional(),
  tools: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  mcpServers: z.array(z.string()).optional(),
  toolDefaults: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

const PresetPatchSchema = PresetBodySchema.partial();

const PresetParamsSchema = z.object({ id: z.string().min(1) });

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/presets",
  tags: ["agent"],
  summary: "List built-in and custom expert modes",
  operationId: "listAgentPresets",
  responses: { 200: jsonContent(z.object({ presets: z.array(PresetSchema) }), "Presets") },
});

const toolsRoute = createRoute({
  method: "get",
  path: "/api/v1/agent/tools",
  tags: ["agent"],
  summary: "Tool catalog for the preset editor",
  operationId: "getAgentTools",
  responses: {
    200: jsonContent(
      z.object({
        tools: z.array(
          z.object({
            name: z.string(),
            label: z.string(),
            labelZh: z.string(),
            optIn: z.boolean(),
            description: z.string(),
            descriptionZh: z.string(),
            parameters: z.unknown(),
            usage: z.number(),
          }),
        ),
        skills: z.array(
          z.object({
            prompt: z.string(),
            id: z.string(),
            name: z.string(),
            nameEn: z.string(),
            description: z.string(),
            descriptionEn: z.string(),
          }),
        ),
        mcpServers: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            nameEn: z.string(),
            description: z.string(),
            descriptionEn: z.string(),
            tools: z.array(z.string()),
          }),
        ),
        discover: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            nameEn: z.string(),
            description: z.string(),
            descriptionEn: z.string(),
          }),
        ),
      }),
      "Tool catalog",
    ),
  },
});

const createRouteDef = createRoute({
  method: "post",
  path: "/api/v1/agent/presets",
  tags: ["agent"],
  summary: "Create a custom expert mode",
  operationId: "createAgentPreset",
  request: { body: { content: { "application/json": { schema: PresetBodySchema } } } },
  responses: { 201: jsonContent(z.object({ preset: PresetSchema }), "Created preset") },
});

const updateRoute = createRoute({
  method: "put",
  path: "/api/v1/agent/presets/{id}",
  tags: ["agent"],
  summary: "Update a custom expert mode",
  operationId: "updateAgentPreset",
  request: {
    params: PresetParamsSchema,
    body: { content: { "application/json": { schema: PresetPatchSchema } } },
  },
  responses: { 200: jsonContent(z.object({ preset: PresetSchema }), "Updated preset") },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/api/v1/agent/presets/{id}",
  tags: ["agent"],
  summary: "Delete a custom expert mode",
  operationId: "deleteAgentPreset",
  request: { params: PresetParamsSchema },
  responses: { 200: jsonContent(z.object({ ok: z.boolean() }), "Deleted") },
});

function toPresetDto(row: {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  model: string | null;
  tools: string[] | null;
  skills: string[] | null;
  mcpServers: string[] | null;
  toolDefaults: Record<string, Record<string, unknown>> | null;
}) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    systemPrompt: row.systemPrompt,
    model: row.model ?? null,
    tools: row.tools ?? [],
    skills: row.skills ?? [],
    mcpServers: row.mcpServers ?? [],
    toolDefaults: row.toolDefaults ?? {},
    builtin: "builtin" in row && row.builtin === true,
  };
}

export function registerPresetRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(listRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const presets = await requireService(c).listPresets(userId);
      return c.json({ presets }, 200);
    })
    .openapi(toolsRoute, async (c) => c.json(await requireService(c).toolCatalog(), 200))
    .openapi(createRouteDef, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const body = c.req.valid("json");
      const row = await requireService(c).createPreset(userId, body);
      if (row === undefined) throw new Error("preset insert returned no row");
      return c.json({ preset: toPresetDto(row) }, 201);
    })
    .openapi(updateRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const { id } = c.req.valid("param");
      const row = await requireService(c).updatePreset(userId, id, c.req.valid("json"));
      return c.json({ preset: toPresetDto(row) }, 200);
    })
    .openapi(deleteRoute, async (c) => {
      const userId = requireUserId(c.get("auth"), c.get("user"));
      const { id } = c.req.valid("param");
      await requireService(c).deletePreset(userId, id);
      return c.json({ ok: true }, 200);
    });
}
