import { eq } from "drizzle-orm";
import { type JsonValue, systemFlags } from "../schema/system-flags";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/** One stored flag (repository contract uses ISO timestamps). */
export interface SystemFlag<T extends JsonValue = JsonValue> {
  key: string;
  value: T;
  /** ISO-8601 timestamp of the last write. */
  updatedAt: string;
  /** Operator id of the last write; null for system writes. */
  updatedBy: string | null;
  /** Why the value changed; null when no reason was recorded. */
  reason: string | null;
}

export interface SetSystemFlagInput<T extends JsonValue = JsonValue> {
  key: string;
  value: T;
  /** Operator id recorded as `updated_by`. */
  updatedBy?: string | null;
  /** Human-readable reason recorded on the row. */
  reason?: string | null;
  /** Write time; defaults to now. */
  updatedAt?: Date;
}

function normaliseKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length === 0) throw new Error("flag key must not be empty");
  if (trimmed.length > 120) throw new Error("flag key must not exceed 120 characters");
  return trimmed;
}

/**
 * Rejects values that would not survive the SQLite JSON round-trip.
 *
 * The JSON column serialises with `JSON.stringify`, which silently drops
 * `undefined` members and throws on cycles / BigInt. Doing the round-trip here
 * makes the stored document exactly what `getFlag` returns, matching the audit
 * payload normalisation.
 */
function normaliseValue<T extends JsonValue>(value: T): T {
  let serialised: string | undefined;
  try {
    serialised = JSON.stringify(value);
  } catch (error) {
    throw new Error(`flag value is not JSON-serialisable: ${(error as Error).message}`);
  }
  if (serialised === undefined) throw new Error("flag value is not JSON-serialisable");
  return JSON.parse(serialised) as T;
}

function toFlag<T extends JsonValue>(row: typeof systemFlags.$inferSelect): SystemFlag<T> {
  return {
    key: row.key,
    value: normaliseValue(row.value as T),
    updatedAt: toIsoString(row.updatedAt),
    updatedBy: row.updatedBy,
    reason: row.reason,
  };
}

/** Reads one flag; a missing row means "never written" and returns null. */
export async function getFlag<T extends JsonValue = JsonValue>(
  db: Db,
  key: string,
): Promise<SystemFlag<T> | null> {
  const [row] = await db
    .select()
    .from(systemFlags)
    .where(eq(systemFlags.key, normaliseKey(key)))
    .limit(1);
  return row ? toFlag<T>(row) : null;
}

/**
 * Inserts or replaces one flag atomically.
 *
 * Upsert (not append): the audit log is the history, this table is the current
 * state. A concurrent freeze/reset is resolved by SQLite's single-writer lock, so
 * the last committed write wins — and the loser is still visible in the audit log.
 */
export async function setFlag<T extends JsonValue = JsonValue>(
  db: Db,
  input: SetSystemFlagInput<T>,
): Promise<SystemFlag<T>> {
  const key = normaliseKey(input.key);
  const value = normaliseValue(input.value);
  const updatedAt = input.updatedAt ?? new Date();
  if (Number.isNaN(updatedAt.getTime())) throw new Error("updatedAt must be a valid date");

  const [row] = await db
    .insert(systemFlags)
    .values({
      key,
      value,
      updatedAt,
      updatedBy: input.updatedBy ?? null,
      reason: input.reason ?? null,
    })
    .onConflictDoUpdate({
      target: systemFlags.key,
      set: {
        value,
        updatedAt,
        updatedBy: input.updatedBy ?? null,
        reason: input.reason ?? null,
      },
    })
    .returning();
  if (!row) throw new Error("Failed to write system flag");
  return toFlag<T>(row);
}

/** Deletes one flag; returns false when it did not exist. */
export async function deleteFlag(db: Db, key: string): Promise<boolean> {
  const deleted = await db
    .delete(systemFlags)
    .where(eq(systemFlags.key, normaliseKey(key)))
    .returning({ key: systemFlags.key });
  return deleted.length > 0;
}
