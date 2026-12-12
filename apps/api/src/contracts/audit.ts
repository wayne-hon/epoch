import { z } from "zod";
import { JsonObjectSchema } from "./registry";

/**
 * Audit-log HTTP contracts.
 *
 * The log is append-only: there are no write endpoints here. Rows are produced
 * by the server when something attributable happens (a validation run, a
 * strategy transition, a registry write), and this read surface is how an
 * operator reconstructs "who did what, when, and from which request".
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const AuditLogEntrySchema = z.object({
  id: z.uuid(),
  /** Actor user id; null for system/automated writes. */
  actorId: z.string().min(1).nullable(),
  /** Dotted action name, e.g. `experiment.validate`. */
  action: z.string().min(1),
  /** Entity type the action touched, e.g. `experiment`. */
  entity: z.string().min(1),
  /** Row id inside the entity; null for cross-entity actions. */
  entityId: z.string().min(1).nullable(),
  /** Structured evidence for the action. */
  payload: JsonObjectSchema.nullable(),
  /** Request id of the HTTP call that caused the write. */
  requestId: z.string().min(1).nullable(),
  createdAt: IsoDateTimeSchema,
});

export const AuditListQuerySchema = z.object({
  entity: z.string().trim().min(1).max(80).optional(),
  entityId: z.string().trim().min(1).max(200).optional(),
  /** Filter to one action, e.g. `experiment.validate`. */
  action: z.string().trim().min(1).max(160).optional(),
  /** Filter to one actor; `system` is not a real id, so use `entity`/`action` for those. */
  actorId: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const AuditListResponseSchema = z.object({
  entries: z.array(AuditLogEntrySchema),
});
