import { eq } from "drizzle-orm";
import {
  type JsonValue,
  KILL_SWITCH_FLAG_KEY,
  type KillSwitchFlagValue,
  systemFlags,
} from "../schema/system-flags";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

export { KILL_SWITCH_FLAG_KEY, type KillSwitchFlagValue };

/**
 * Persistence for `system_flags` (see `schema/system-flags.ts`).
 *
 * Three narrow operations are exported and nothing else: read one flag, write
 * one flag (upsert, because a flag has no history of its own — transitions go to
 * the audit log), delete one flag. Domain rules such as "a freeze needs a named
 * actor and a reason" belong to the HTTP layer that owns the request; this module
 * only guarantees that what is stored is valid JSON and that timestamps round-trip
 * as ISO strings.
 *
 * There is intentionally no `listFlags()` yet: the platform has exactly one
 * operator-controlled switch, and a generic list endpoint would invite treating
 * this table as configuration.
 */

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

/* -------------------------------------------------------------------------- */
/* Kill switch                                                                 */
/* -------------------------------------------------------------------------- */

/** Kill-switch state as exposed to callers (cleared/armed reads as defaults). */
export interface KillSwitchState {
  frozen: boolean;
  reason: string | null;
  /** ISO-8601 freeze instant; null while armed. */
  since: string | null;
  actorId: string | null;
}

/** The armed state: what a missing or legacy-shaped flag is read as. */
export const ARMED_KILL_SWITCH: KillSwitchState = {
  frozen: false,
  reason: null,
  since: null,
  actorId: null,
};

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Defensive projection of the stored document.
 *
 * Reads never throw on a malformed flag: `frozen !== true` is treated as armed,
 * because a corrupt/missing flag must not invent a freeze (the failure mode of
 * blocking all paper writes forever). The freeze *path* is strict (it requires a
 * named actor and a reason before it writes); the read path is lenient.
 */
export function toKillSwitchState(flag: SystemFlag | null): KillSwitchState {
  if (!flag || !isJsonObject(flag.value)) return { ...ARMED_KILL_SWITCH };
  const value = flag.value;
  const frozen = value.frozen === true;
  if (!frozen) {
    return {
      frozen: false,
      reason: typeof value.reason === "string" ? value.reason : flag.reason,
      since: null,
      actorId: typeof value.actorId === "string" ? value.actorId : flag.updatedBy,
    };
  }
  return {
    frozen: true,
    reason: typeof value.reason === "string" ? value.reason : flag.reason,
    since: typeof value.since === "string" ? value.since : null,
    actorId: typeof value.actorId === "string" ? value.actorId : flag.updatedBy,
  };
}

/** Reads the current kill-switch state (armed when the flag was never written). */
export async function getKillSwitch(db: Db): Promise<KillSwitchState> {
  return toKillSwitchState(await getFlag<KillSwitchFlagValue>(db, KILL_SWITCH_FLAG_KEY));
}

/** Overwrites the stored kill-switch document; the caller owns the domain rules. */
export async function setKillSwitch(
  db: Db,
  state: KillSwitchState,
  input: { updatedBy: string; reason: string; updatedAt?: Date },
): Promise<KillSwitchState> {
  const value: KillSwitchFlagValue = {
    frozen: state.frozen,
    reason: state.reason,
    actorId: state.actorId,
    since: state.since,
  };
  const flag = await setFlag(db, {
    key: KILL_SWITCH_FLAG_KEY,
    value,
    updatedBy: input.updatedBy,
    reason: input.reason,
    ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
  });
  return toKillSwitchState(flag);
}
