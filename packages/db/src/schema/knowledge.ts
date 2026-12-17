import { randomUUID } from "node:crypto";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

export const knowledgeNotes = sqliteTable(
  "knowledge_notes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    evidence: text("evidence").notNull().default(""),
    scope: text("scope").notNull().default(""),
    // Null on pre-migration notes: never discard or silently merge existing research.
    fingerprint: text("fingerprint"),
    searchable: integer("searchable", { mode: "boolean" }).notNull().default(false),
    revision: integer("revision").notNull().default(1),
    updatedAt: integer("updated_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    uniqueIndex("knowledge_owner_claim").on(table.owner, table.fingerprint),
    index("knowledge_owner_updated").on(table.owner, table.updatedAt),
  ],
);
