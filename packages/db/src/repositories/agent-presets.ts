import { and, asc, eq, isNull, or } from "drizzle-orm";
import { agentPresets } from "../schema/agent";
import type { Db } from "../types";

export interface AgentPresetInput {
  userId: string | null;
  name: string;
  description?: string;
  systemPrompt?: string;
  model?: string | null;
  tools?: string[];
  skills?: string[];
  mcpServers?: string[];
  toolDefaults?: Record<string, Record<string, unknown>>;
}

/** Built-in (userId null) + the current user's own presets. */
export async function listAgentPresets(db: Db, userId: string | null) {
  const where =
    userId === null
      ? isNull(agentPresets.userId)
      : or(isNull(agentPresets.userId), eq(agentPresets.userId, userId));
  return db.select().from(agentPresets).where(where).orderBy(asc(agentPresets.createdAt));
}

export async function findAgentPreset(db: Db, id: string) {
  const [row] = await db.select().from(agentPresets).where(eq(agentPresets.id, id)).limit(1);
  return row ?? null;
}

export async function createAgentPreset(db: Db, input: AgentPresetInput) {
  const [row] = await db
    .insert(agentPresets)
    .values({
      userId: input.userId,
      name: input.name,
      description: input.description ?? "",
      systemPrompt: input.systemPrompt ?? "",
      model: input.model ?? null,
      tools: input.tools ?? [],
      skills: input.skills ?? [],
      mcpServers: input.mcpServers ?? [],
      toolDefaults: input.toolDefaults ?? {},
    })
    .returning();
  return row;
}

export async function updateAgentPreset(
  db: Db,
  id: string,
  userId: string | null,
  patch: Partial<Omit<AgentPresetInput, "userId">>,
) {
  const ownership = userId === null ? isNull(agentPresets.userId) : eq(agentPresets.userId, userId);
  const [row] = await db
    .update(agentPresets)
    .set({
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.description === undefined ? {} : { description: patch.description }),
      ...(patch.systemPrompt === undefined ? {} : { systemPrompt: patch.systemPrompt }),
      ...(patch.model === undefined ? {} : { model: patch.model }),
      ...(patch.tools === undefined ? {} : { tools: patch.tools }),
      ...(patch.skills === undefined ? {} : { skills: patch.skills }),
      ...(patch.mcpServers === undefined ? {} : { mcpServers: patch.mcpServers }),
      ...(patch.toolDefaults === undefined ? {} : { toolDefaults: patch.toolDefaults }),
      updatedAt: new Date(),
    })
    .where(and(eq(agentPresets.id, id), ownership))
    .returning();
  return row ?? null;
}

export async function deleteAgentPreset(db: Db, id: string, userId: string | null) {
  const ownership = userId === null ? isNull(agentPresets.userId) : eq(agentPresets.userId, userId);
  const rows = await db
    .delete(agentPresets)
    .where(and(eq(agentPresets.id, id), ownership))
    .returning({ id: agentPresets.id });
  return rows.length > 0;
}
