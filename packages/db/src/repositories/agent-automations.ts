import type {
  AutomationCondition,
  AutomationKind,
  AutomationRunStatus,
  AutomationSchedule,
} from "@epoch/core";
import { and, asc, eq, isNull } from "drizzle-orm";
import { agentAutomations } from "../schema/automations";
import type { Db } from "../types";

export type { AgentAutomation } from "../schema/automations";

export interface AgentAutomationInput {
  userId: string | null;
  name: string;
  kind: AutomationKind;
  enabled?: boolean;
  prompt: string;
  sessionId?: string | null;
  presetId?: string | null;
  schedule?: AutomationSchedule | null;
  condition?: AutomationCondition | null;
  nextRunAt?: Date | null;
}

/**
 * Automation CRUD.
 *
 * `userId === null` means the local/unauthenticated demo: rows are stored with
 * a null owner and listed back as "system" rules, mirroring how agent presets
 * treat built-ins.
 */
export async function listAgentAutomations(db: Db, userId: string | null) {
  const where =
    userId === null ? isNull(agentAutomations.userId) : eq(agentAutomations.userId, userId);
  return db.select().from(agentAutomations).where(where).orderBy(asc(agentAutomations.createdAt));
}

/** Scheduler query: every enabled rule across all users. */
export async function listEnabledAgentAutomations(db: Db) {
  return db
    .select()
    .from(agentAutomations)
    .where(eq(agentAutomations.enabled, true))
    .orderBy(asc(agentAutomations.createdAt));
}

export async function findAgentAutomation(db: Db, id: string) {
  const [row] = await db
    .select()
    .from(agentAutomations)
    .where(eq(agentAutomations.id, id))
    .limit(1);
  return row ?? null;
}

export async function createAgentAutomation(db: Db, input: AgentAutomationInput) {
  const [row] = await db
    .insert(agentAutomations)
    .values({
      userId: input.userId,
      name: input.name,
      kind: input.kind,
      enabled: input.enabled ?? true,
      prompt: input.prompt,
      sessionId: input.sessionId,
      presetId: input.presetId ?? null,
      schedule: input.schedule ?? null,
      condition: input.condition ?? null,
      nextRunAt: input.nextRunAt ?? null,
    })
    .returning();
  return row;
}

export async function updateAgentAutomation(
  db: Db,
  id: string,
  userId: string | null,
  patch: Partial<Omit<AgentAutomationInput, "userId">> & { conditionArmed?: boolean },
) {
  const ownership =
    userId === null ? isNull(agentAutomations.userId) : eq(agentAutomations.userId, userId);
  const [row] = await db
    .update(agentAutomations)
    .set({
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.kind === undefined ? {} : { kind: patch.kind }),
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.prompt === undefined ? {} : { prompt: patch.prompt }),
      ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
      ...(patch.presetId === undefined ? {} : { presetId: patch.presetId }),
      ...(patch.schedule === undefined ? {} : { schedule: patch.schedule }),
      ...(patch.condition === undefined ? {} : { condition: patch.condition }),
      ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
      ...(patch.conditionArmed === undefined ? {} : { conditionArmed: patch.conditionArmed }),
      updatedAt: new Date(),
    })
    .where(and(eq(agentAutomations.id, id), ownership))
    .returning();
  return row ?? null;
}

export async function deleteAgentAutomation(db: Db, id: string, userId: string | null) {
  const ownership =
    userId === null ? isNull(agentAutomations.userId) : eq(agentAutomations.userId, userId);
  const rows = await db
    .delete(agentAutomations)
    .where(and(eq(agentAutomations.id, id), ownership))
    .returning({ id: agentAutomations.id });
  return rows.length > 0;
}

export interface AutomationRunPatch {
  lastRunAt: Date;
  lastSessionId?: string | null;
  lastStatus: AutomationRunStatus;
  lastError?: string | null;
  nextRunAt?: Date | null;
  conditionArmed?: boolean;
}

/** Records one execution attempt; the scheduler and manual run share this path. */
export async function markAgentAutomationRun(db: Db, id: string, patch: AutomationRunPatch) {
  const [row] = await db
    .update(agentAutomations)
    .set({
      lastRunAt: patch.lastRunAt,
      ...(patch.lastSessionId === undefined ? {} : { lastSessionId: patch.lastSessionId }),
      lastStatus: patch.lastStatus,
      lastError: patch.lastError ?? null,
      ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
      ...(patch.conditionArmed === undefined ? {} : { conditionArmed: patch.conditionArmed }),
      updatedAt: new Date(),
    })
    .where(eq(agentAutomations.id, id))
    .returning();
  return row ?? null;
}

/** Scheduler-owned state updates that are not user edits. */
export async function setAgentAutomationSchedulerState(
  db: Db,
  id: string,
  patch: { nextRunAt?: Date | null; conditionArmed?: boolean },
) {
  const [row] = await db
    .update(agentAutomations)
    .set({
      ...(patch.nextRunAt === undefined ? {} : { nextRunAt: patch.nextRunAt }),
      ...(patch.conditionArmed === undefined ? {} : { conditionArmed: patch.conditionArmed }),
    })
    .where(eq(agentAutomations.id, id))
    .returning();
  return row ?? null;
}
