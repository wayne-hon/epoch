import { type Db, findAgentSession } from "@epoch/db";
import type { AgentService } from "../agent/service";
import { badRequest, notFound } from "../lib/errors";

export async function assertBinding(
  db: Db,
  userId: string | null,
  sessionId: string | null,
  presetId: string | null,
) {
  if (!sessionId) throw badRequest("请先为任务绑定会话");
  const session = await findAgentSession(db, sessionId);
  if (!session || session.userId !== userId) throw notFound("会话不可用");
  if (session.archived) throw badRequest("会话已归档，请先恢复或重新绑定");
  if ((session.presetId ?? "standard") !== (presetId ?? "standard"))
    throw badRequest("会话与任务模式不匹配");
  return session.id;
}

/** A new binding is created at configuration, never as an execution fallback. */
export async function bindSession(
  db: Db,
  agent: AgentService,
  userId: string | null,
  sessionId: string | null | undefined,
  presetId: string | null,
  title: string,
) {
  if (sessionId != null) return assertBinding(db, userId, sessionId, presetId);
  return (await agent.createSession({ userId, presetId, title })).id;
}
