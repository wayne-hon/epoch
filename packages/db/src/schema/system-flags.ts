import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Operator-controlled runtime flags: small, named, human-written switches that
 * change the behaviour of the running platform without a deploy.
 *
 * This is deliberately *not* a config table. Versioned configuration lives in
 * `config/` and is reviewed like code; `system_flags` is for the handful of
 * states that must change within seconds and whose only honest representation is
 * "an operator said so, at this instant, with this reason" — today that is the
 * KILL SWITCH. Every row therefore carries `updated_by` and `reason`, and the
 * audit log records each transition separately.
 *
 * Why a single generic table instead of a `kill_switch` table:
 *
 * - the state is one small JSON document keyed by a stable string, and future
 *   switches (maintenance mode, ingest pause) are the same shape;
 * - the KILL SWITCH value is intentionally stored as JSON
 *   (`{ frozen, reason, actorId, since }`) so a later, richer state (scope:
 *   global/account/strategy) does not need a migration to add fields.
 *
 * SQLite mapping follows `docs/design/database.md`: JSON documents as
 * `text({ mode: "json" })` and timestamps as UTC epoch milliseconds.
 */

/** A JSON document as it survives a round-trip through SQLite. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** The only flag key the platform recognises today. */
export const KILL_SWITCH_FLAG_KEY = "kill_switch";

/**
 * Value document stored under {@link KILL_SWITCH_FLAG_KEY}.
 *
 * `frozen: false` is a *tombstone*: the row is kept after a reset so the API can
 * report who released the switch and why (`since` becomes null). A missing row
 * means "never touched" and is equivalent to armed.
 */
export type KillSwitchFlagValue = {
  frozen: boolean;
  /** Non-empty while frozen; carries the reset rationale while armed again. */
  reason: string | null;
  /** Id of the operator who froze/reset; `system` on auth-less local boots. */
  actorId: string | null;
  /** ISO-8601 instant of the freeze; null once armed again. */
  since: string | null;
};

export const systemFlags = sqliteTable("system_flags", {
  /** Stable flag name, e.g. `kill_switch`. */
  key: text("key").primaryKey(),
  /** JSON document; shape is owned by the flag's consumer (see above). */
  value: text("value", { mode: "json" }).$type<JsonValue>().notNull(),
  /** Last write time (UTC). */
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  /** Operator id of the last write; null when written by a system path. */
  updatedBy: text("updated_by"),
  /** Why the value changed; required for a freeze/reset by the API layer. */
  reason: text("reason"),
});

export type SystemFlagRow = typeof systemFlags.$inferSelect;
export type NewSystemFlagRow = typeof systemFlags.$inferInsert;
