import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@epoch/agent";
import type { FolderCommand } from "@epoch/agent/workspace";
import { and, asc, desc, eq, isNull, notExists, sql } from "drizzle-orm";
import {
  agentCompactions,
  agentFiles,
  agentMessages,
  agentSessions,
  agentWorkspaces,
} from "../schema/agent";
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
  workspaceId?: string | null;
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
      workspaceId: input.workspaceId ?? null,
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
  userId: string | null,
  limit = -1,
): Promise<AgentSessionRecord[]> {
  const rows = await db
    .select()
    .from(agentSessions)
    .where(userId === null ? isNull(agentSessions.userId) : eq(agentSessions.userId, userId))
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
  checkpoint?: { summary: string; tokensBefore: number; messagesSummarized: number },
): Promise<void> {
  await db.transaction(async (tx) => {
    if (checkpoint) {
      const retained = new Set(messages.map((m) => m.id));
      const archive = (
        await tx
          .select({ payload: agentMessages.payload })
          .from(agentMessages)
          .where(eq(agentMessages.sessionId, sessionId))
          .orderBy(asc(agentMessages.seq))
      )
        .map((r) => r.payload)
        .filter((m) => !retained.has(m.id) && m.role !== "system");
      await tx.insert(agentCompactions).values({ ...checkpoint, sessionId, archive });
    }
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

export async function archivedResearch(db: Db, sessionId: string) {
  const snapshots = await db
    .select({ archive: agentCompactions.archive, createdAt: agentCompactions.createdAt })
    .from(agentCompactions)
    .where(eq(agentCompactions.sessionId, sessionId))
    .orderBy(desc(agentCompactions.createdAt))
    .limit(20);
  return snapshots.flatMap(({ archive, createdAt }) => {
    const texts = archive?.flatMap((m) =>
      m.role === "assistant" && m.stopReason === "stop"
        ? m.content.flatMap((p) => (p.type === "text" ? p.text : []))
        : [],
    );
    return texts?.length
      ? [
          {
            name: `研究回看-${createdAt.toISOString().replaceAll(":", "-")}.md`,
            content: texts.join("\n\n---\n\n"),
          },
        ]
      : [];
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

export async function patchSession(
  db: Db,
  id: string,
  patch: Partial<
    Pick<AgentSessionRecord, "title" | "model" | "archived" | "workspaceId" | "effort">
  >,
) {
  const [row] = await db
    .update(agentSessions)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(agentSessions.id, id))
    .returning();
  if (!row) throw new Error("Missing session");
  return toSessionRecord(row);
}

export async function branchSession(db: Db, session: AgentSessionRecord) {
  return db.transaction(async (tx) => {
    const { userId, model, provider, presetId } = session;
    const [child] = await tx
      .insert(agentSessions)
      .values({
        userId,
        model,
        provider,
        presetId,
        workspaceId: session.workspaceId,
        effort: session.effort,
        parentId: session.id,
        title: `${session.title.slice(0, 74)} · ↗`,
      })
      .returning();
    if (!child) throw new Error("Failed to branch session");
    const history = await tx
      .select()
      .from(agentMessages)
      .where(eq(agentMessages.sessionId, session.id));
    for (const { seq, role, payload } of history) {
      const id = randomUUID();
      await tx
        .insert(agentMessages)
        .values({ id, seq, role, sessionId: child.id, payload: { ...payload, id } });
    }
    await tx.run(
      sql`INSERT INTO agent_files (id,session_id,name,content) SELECT lower(hex(randomblob(16))),${child.id},name,content FROM agent_files WHERE session_id=${session.id}`,
    );
    return toSessionRecord(child);
  });
}

export async function saveWorkspaceFile(db: Db, sessionId: string, name: string, content: string) {
  await db
    .insert(agentFiles)
    .values({ sessionId, name, content })
    .onConflictDoUpdate({ target: [agentFiles.sessionId, agentFiles.name], set: { content } });
}
export async function workspaceFiles(db: Db, sessionId: string) {
  return db
    .select({ name: agentFiles.name, content: agentFiles.content })
    .from(agentFiles)
    .where(eq(agentFiles.sessionId, sessionId))
    .orderBy(asc(agentFiles.name));
}

function workspaceOwner(userId: string | null) {
  return userId === null ? isNull(agentWorkspaces.userId) : eq(agentWorkspaces.userId, userId);
}
export function listWorkspaces(db: Db, userId: string | null) {
  return db
    .select({ name: agentWorkspaces.name, id: agentWorkspaces.id })
    .from(agentWorkspaces)
    .where(workspaceOwner(userId))
    .orderBy(asc(agentWorkspaces.name));
}
export async function changeWorkspace(db: Db, userId: string | null, command: FolderCommand) {
  const fields = { id: agentWorkspaces.id };
  if (command.action === "create")
    return (
      await db.insert(agentWorkspaces).values({ userId, name: command.name }).returning(fields)
    )[0];
  const owned = and(workspaceOwner(userId), eq(agentWorkspaces.id, command.id));
  if (command.action === "rename")
    return (
      await db.update(agentWorkspaces).set({ name: command.name }).where(owned).returning(fields)
    )[0];
  // Archived sessions count too. Test emptiness in the delete statement itself.
  return (
    await db
      .delete(agentWorkspaces)
      .where(
        and(
          owned,
          notExists(
            db
              .select({ id: agentSessions.id })
              .from(agentSessions)
              .where(eq(agentSessions.workspaceId, command.id)),
          ),
        ),
      )
      .returning(fields)
  )[0];
}
