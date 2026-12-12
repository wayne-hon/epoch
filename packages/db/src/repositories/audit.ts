import { and, desc, eq } from "drizzle-orm";
import { auditLog } from "../schema/audit";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";
import type { JsonObject } from "./registry";

/**
 * Append-only audit-log persistence.
 *
 * The module intentionally exposes only two functions — {@link appendAudit} and
 * {@link listAudit}. There is no update or delete path: audit rows are evidence,
 * and an "edit history" table that can be edited is not evidence. Corrections
 * are made by appending a compensating entry (e.g. `strategy.bury.corrected`).
 *
 * `actorId` is a plain text column with no foreign key. Deleting a user must not
 * rewrite or orphan history, so the audit log records the id it saw and never
 * cascades.
 */

export interface AppendAuditInput {
  /** User id of the actor; null/omitted for system/automated writes. */
  actorId?: string | null;
  /** Dotted action name, e.g. `experiment.validate`. */
  action: string;
  /** Entity type, e.g. `experiment`. */
  entity: string;
  /** Row id inside the entity; null for cross-entity actions. */
  entityId?: string | null;
  /** Structured evidence for the action. */
  payload?: JsonObject | null;
  /** Request id of the causing HTTP call, when there was one. */
  requestId?: string | null;
}

export interface AuditLogEntry {
  id: string;
  actorId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  payload: JsonObject | null;
  requestId: string | null;
  /** ISO-8601 timestamp (repository contract; SQLite stores epoch millis). */
  createdAt: string;
}

export interface ListAuditOptions {
  /** Exact entity type filter. */
  entity?: string;
  /** Exact entity id filter; combined with `entity` when both are given. */
  entityId?: string;
  /** Exact action filter (useful for "who validated anything"). */
  action?: string;
  /** Exact actor filter. */
  actorId?: string;
  /** Maximum number of rows; defaults to 50. */
  limit?: number;
  /** Rows to skip; defaults to 0. */
  offset?: number;
}

function toEntry(row: typeof auditLog.$inferSelect): AuditLogEntry {
  return {
    id: row.id,
    actorId: row.actorId,
    action: row.action,
    entity: row.entity,
    entityId: row.entityId,
    payload: row.payload ?? null,
    requestId: row.requestId,
    createdAt: toIsoString(row.createdAt),
  };
}

/**
 * Appends one audit entry.
 *
 * Normalisation is deliberate: blank `action`/`entity` values are programming
 * errors (an audit row that cannot be filtered is useless), and the payload is
 * round-tripped through JSON so the stored document is exactly what readers get.
 */
export async function appendAudit(db: Db, input: AppendAuditInput): Promise<AuditLogEntry> {
  const action = input.action.trim();
  const entity = input.entity.trim();
  if (action.length === 0) throw new Error("audit action must not be empty");
  if (entity.length === 0) throw new Error("audit entity must not be empty");

  const payload =
    input.payload == null
      ? null
      : ((JSON.parse(JSON.stringify(input.payload)) as JsonObject | undefined) ?? null);

  const [row] = await db
    .insert(auditLog)
    .values({
      actorId: input.actorId ?? null,
      action,
      entity,
      entityId: input.entityId ?? null,
      payload,
      requestId: input.requestId ?? null,
    })
    .returning();
  if (!row) throw new Error("Failed to append audit entry");
  return toEntry(row);
}

/** Lists audit entries newest first, with optional exact-match filters. */
export async function listAudit(db: Db, options: ListAuditOptions = {}): Promise<AuditLogEntry[]> {
  const conditions = [
    options.entity ? eq(auditLog.entity, options.entity) : undefined,
    options.entityId ? eq(auditLog.entityId, options.entityId) : undefined,
    options.action ? eq(auditLog.action, options.action) : undefined,
    options.actorId ? eq(auditLog.actorId, options.actorId) : undefined,
  ].filter((condition) => condition !== undefined);

  const rows = await db
    .select()
    .from(auditLog)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(options.limit ?? 50)
    .offset(options.offset ?? 0);
  return rows.map(toEntry);
}
