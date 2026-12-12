import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@epoch/agent";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("New analysis"),
    model: text("model").notNull(),
    provider: text("provider").notNull(),
    /** Expert mode (preset) chosen when the session was created; null = standard. */
    presetId: text("preset_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index("agent_sessions_user_idx").on(table.userId, table.updatedAt)],
);

/** 可配置的专家模式：不同 tools / SKILL / MCP / 系统提示词偏好。 */
export const agentPresets = sqliteTable(
  "agent_presets",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** null = 系统内置；否则为某个用户的私有模式。 */
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** 追加在基础系统提示词之后的偏好。 */
    systemPrompt: text("system_prompt").notNull().default(""),
    /** 可选模型覆盖；null = 使用全局 AGENT_MODEL。 */
    model: text("model"),
    /** 工具白名单；空数组表示全部工具。 */
    tools: text("tools", { mode: "json" }).$type<string[]>().notNull().default([]),
    skills: text("skills", { mode: "json" }).$type<string[]>().notNull().default([]),
    mcpServers: text("mcp_servers", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** 每个工具的默认参数；调用时与模型参数合并（模型优先）。 */
    toolDefaults: text("tool_defaults", { mode: "json" })
      .$type<Record<string, Record<string, unknown>>>()
      .notNull()
      .default({}),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index("agent_presets_user_idx").on(table.userId, table.updatedAt)],
);

export const agentMessages = sqliteTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    payload: text("payload", { mode: "json" }).$type<AgentMessage>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("agent_messages_session_seq_idx").on(table.sessionId, table.seq)],
);

/** Audit trail for context compaction. Message rows may be replaced; this record survives. */
export const agentCompactions = sqliteTable(
  "agent_compactions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    summary: text("summary").notNull(),
    tokensBefore: integer("tokens_before").notNull(),
    messagesSummarized: integer("messages_summarized").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("agent_compactions_session_idx").on(table.sessionId, table.createdAt)],
);

export type AgentSessionRow = typeof agentSessions.$inferSelect;
export type AgentMessageRow = typeof agentMessages.$inferSelect;
