import type { AgentMessage } from "@epoch/agent";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { agentCompactions, agentMessages, agentSessions } from "../schema/agent";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Agent session rows as the repositories expose them.
 *
 * The table stores timestamps as epoch milliseconds, but the external contract
 * (HTTP DTOs, apps/api service) is ISO strings, so the mapping happens here and
 * the API layer stays untouched.
 */
export type AgentSessionRecord = Omit<
  typeof agentSessions.$inferSelect,
  "createdAt" | "updatedAt"
> & {
  createdAt: string;
  updatedAt: string;
};

function toSessionRecord(row: typeof agentSessions.$inferSelect): AgentSessionRecord {
  return {
    ...row,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

export interface CreateAgentSessionInput {
  userId?: string | null;
  title?: string;
  model: string;
  provider: string;
  presetId?: string | null;
}

export async function createAgentSession(
  db: Db,
  input: CreateAgentSessionInput,
): Promise<AgentSessionRecord> {
  const [row] = await db
    .insert(agentSessions)
    .values({
      userId: input.userId ?? null,
      title: input.title ?? "New analysis",
      model: input.model,
      provider: input.provider,
      presetId: input.presetId ?? null,
    })
    .returning();
  if (!row) throw new Error("Failed to create agent session");
  return toSessionRecord(row);
}

export async function listAgentSessions(
  db: Db,
  userId: string,
  limit = 30,
): Promise<AgentSessionRecord[]> {
  const rows = await db
    .select()
    .from(agentSessions)
    .where(eq(agentSessions.userId, userId))
    .orderBy(desc(agentSessions.updatedAt))
    .limit(limit);
  return rows.map(toSessionRecord);
}

export async function findAgentSession(db: Db, id: string): Promise<AgentSessionRecord | null> {
  const [row] = await db.select().from(agentSessions).where(eq(agentSessions.id, id)).limit(1);
  return row ? toSessionRecord(row) : null;
}

export async function touchAgentSession(db: Db, id: string, title?: string) {
  await db
    .update(agentSessions)
    .set({
      updatedAt: new Date(),
      ...(title ? { title } : {}),
    })
    .where(eq(agentSessions.id, id));
}

export async function deleteAgentSession(db: Db, id: string) {
  await db.delete(agentSessions).where(eq(agentSessions.id, id));
}

export async function listAgentMessages(db: Db, sessionId: string): Promise<AgentMessage[]> {
  const rows = await db
    .select({ payload: agentMessages.payload })
    .from(agentMessages)
    .where(eq(agentMessages.sessionId, sessionId))
    .orderBy(asc(agentMessages.seq));
  return rows.map((row) => row.payload);
}

export async function appendAgentMessage(
  db: Db,
  sessionId: string,
  message: AgentMessage,
): Promise<void> {
  const [row] = await db
    .select({ highest: sql<number>`coalesce(max(${agentMessages.seq}), -1)` })
    .from(agentMessages)
    .where(eq(agentMessages.sessionId, sessionId));
  const seq = Number(row?.highest ?? -1) + 1;

  await db.insert(agentMessages).values({
    id: message.id,
    sessionId,
    seq,
    role: message.role,
    payload: message,
  });
}

/** Replaces the projected transcript, used after compaction. */
export async function replaceAgentMessages(
  db: Db,
  sessionId: string,
  messages: readonly AgentMessage[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(agentMessages).where(eq(agentMessages.sessionId, sessionId));
    if (messages.length === 0) return;
    await tx.insert(agentMessages).values(
      messages.map((message, index) => ({
        id: message.id,
        sessionId,
        seq: index,
        role: message.role,
        payload: message,
      })),
    );
  });
}

export async function recordAgentCompaction(
  db: Db,
  input: {
    sessionId: string;
    summary: string;
    tokensBefore: number;
    messagesSummarized: number;
  },
): Promise<void> {
  await db.insert(agentCompactions).values(input);
}

export async function getAgentSessionForUser(
  db: Db,
  id: string,
  userId: string,
): Promise<AgentSessionRecord | null> {
  const [row] = await db
    .select()
    .from(agentSessions)
    .where(and(eq(agentSessions.id, id), eq(agentSessions.userId, userId)))
    .limit(1);
  return row ? toSessionRecord(row) : null;
}

/** Tool call counts across persisted sessions (for the tool manager). */
export async function countToolUsage(db: Db): Promise<Record<string, number>> {
  const rows = await db.all<unknown[]>(
    sql`SELECT json_extract(payload, '$.toolName') AS name, COUNT(*) AS n
        FROM agent_messages
        WHERE role = 'toolResult'
        GROUP BY name`,
  );
  const usage: Record<string, number> = {};
  for (const row of rows) {
    const record = row as unknown[];
    const name = record[0] == null ? "" : String(record[0]);
    const count = Number(record[1] ?? 0);
    if (name.length > 0) usage[name] = count;
  }
  return usage;
}
