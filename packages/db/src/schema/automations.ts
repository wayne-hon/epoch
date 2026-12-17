import { randomUUID } from "node:crypto";
import type {
  AutomationCondition,
  AutomationKind,
  AutomationRunStatus,
  AutomationSchedule,
} from "@epoch/core";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { agentSessions } from "./agent";
import { users } from "./auth";

/**
 * User-defined agent automations (daily schedules + market-condition triggers).
 *
 * Execution state lives on the row rather than in a separate ledger: the first
 * version only needs "when did it last fire, which session did it create, did
 * it fail", and keeping it here makes the scheduler a single-row update.
 */
export const agentAutomations = sqliteTable(
  "agent_automations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** null = 本地/未启用认证环境创建的规则。 */
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<AutomationKind>().notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** 触发时发给 Agent 的提示词。 */
    prompt: text("prompt").notNull(),
    /** 触发时使用的模式；null = 标准模式。 */
    presetId: text("preset_id"),
    schedule: text("schedule", { mode: "json" }).$type<AutomationSchedule | null>(),
    condition: text("condition", { mode: "json" }).$type<AutomationCondition | null>(),
    /** 定时任务的下一次触发时刻；条件任务不使用。 */
    nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
    lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
    sessionId: text("session_id").references(() => agentSessions.id, { onDelete: "set null" }),
    lastSessionId: text("last_session_id"),
    lastStatus: text("last_status").$type<AutomationRunStatus | null>(),
    lastError: text("last_error"),
    /**
     * 条件任务的边沿触发状态：true = 条件当前为真且已经触发过；
     * 条件转假后重置，避免持久为真的条件每个 tick 都新建会话。
     */
    conditionArmed: integer("condition_armed", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("agent_automations_user_idx").on(table.userId),
    index("agent_automations_next_idx").on(table.nextRunAt),
  ],
);

export type AgentAutomation = typeof agentAutomations.$inferSelect;
