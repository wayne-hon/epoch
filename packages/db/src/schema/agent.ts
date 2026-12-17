import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@epoch/agent";
import type { Effort } from "@epoch/agent/workspace";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./auth";

export const agentMemories = sqliteTable(
  "agent_memories",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => agentSessions.id, { onDelete: "cascade" }),
    note: text("note").notNull(),
    createdAt: integer("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    uniqueIndex("agent_memory_session_note").on(table.sessionId, table.userId, table.note),
  ],
);

export const agentWorkspaces = sqliteTable("agent_workspaces", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID()),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
});
export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    parentId: text("parent_id"),
    workspaceId: text("workspace_id").references(() => agentWorkspaces.id, {
      onDelete: "set null",
    }),
    effort: text("effort").$type<Effort>().notNull().default("auto"),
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

// One original plan and at most one observation per stage. No edits or branch copies.
export const shortPlanEvents = sqliteTable(
  "short_plan_events",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    phase: text("phase", { enum: ["plan", "auction", "close"] }).notNull(),
    recordedAt: integer("recorded_at").notNull(),
    payload: text("payload", { mode: "json" }).$type<unknown>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.date, t.phase] })],
);

// Workspace files are database-owned, never paths supplied by a model or client.
export const agentFiles = sqliteTable(
  "agent_files",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    content: text("content").notNull(),
  },
  (table) => [uniqueIndex("agent_files_session_name").on(table.sessionId, table.name)],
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
    archive: text("archive", { mode: "json" }).$type<AgentMessage[]>(),
    tokensBefore: integer("tokens_before").notNull(),
    messagesSummarized: integer("messages_summarized").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("agent_compactions_session_idx").on(table.sessionId, table.createdAt)],
);

export type AgentSessionRow = typeof agentSessions.$inferSelect;
export type AgentMessageRow = typeof agentMessages.$inferSelect;
