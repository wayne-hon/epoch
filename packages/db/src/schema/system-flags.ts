import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** A JSON document as it survives a round-trip through SQLite. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export const systemFlags = sqliteTable("system_flags", {
  /** Stable flag name. */
  key: text("key").primaryKey(),
  /** JSON document; shape is owned by the flag's consumer (see above). */
  value: text("value", { mode: "json" }).$type<JsonValue>().notNull(),
  /** Last write time (UTC). */
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  /** Operator id of the last write; null when written by a system path. */
  updatedBy: text("updated_by"),
  /** Why the value changed. */
  reason: text("reason"),
});

export type SystemFlagRow = typeof systemFlags.$inferSelect;
export type NewSystemFlagRow = typeof systemFlags.$inferInsert;
