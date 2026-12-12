import { randomUUID } from "node:crypto";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Append-only audit log.
 *
 * One row per attributable mutation: who (`actorId`, null for system/automated
 * writes), what (`action`, e.g. `experiment.validate`), on which entity, with an
 * optional JSON payload and the request id that produced it.
 *
 * There is deliberately **no update or delete API** in the repository layer and
 * no foreign key on `actorId`: an audit trail must survive account deletion
 * unchanged, otherwise it stops being evidence. `entityId` is nullable because
 * some actions are not scoped to one row (e.g. a batch operation).
 *
 * SQLite mapping: JSON payload as `text({ mode: "json" })`, timestamps as UTC
 * epoch milliseconds (`docs/design/database.md` §3).
 */

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    /** User id of the actor; null means system/automated (no session). */
    actorId: text("actor_id"),
    /** Verb-ish action name, dotted by domain: `experiment.validate`. */
    action: text("action").notNull(),
    /** Entity type the action touched, e.g. `experiment` or `strategy`. */
    entity: text("entity").notNull(),
    /** Row id inside `entity`; null for cross-entity actions. */
    entityId: text("entity_id"),
    /** Structured evidence for the action; null when the action has no payload. */
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>(),
    /** Request id of the HTTP call that caused the write (trace linkage). */
    requestId: text("request_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("audit_log_entity_idx").on(table.entity, table.entityId),
    index("audit_log_action_idx").on(table.action),
    index("audit_log_actor_idx").on(table.actorId),
    index("audit_log_created_idx").on(table.createdAt),
  ],
);

export type AuditLogRow = typeof auditLog.$inferSelect;
export type NewAuditLogRow = typeof auditLog.$inferInsert;
