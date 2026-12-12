import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { experimentRegistry } from "../schema/experiment_registry";
import { toIsoString } from "../sqlite/time";
import type { Db } from "../types";

/**
 * Persistence for the reproducibility registry.
 *
 * A run is identified two ways:
 *
 * - `runId` is the caller's run identity (e.g. `trial:<uuid>`) and is unique.
 * - `(configHash, dataAsOf, seed)` is the *content address* that makes a run
 *   reproducible. The unique index on the triple is the contract: registering
 *   the exact same inputs twice returns the original row instead of creating a
 *   second "discovery" of the same configuration.
 *
 * `configHash` is the SHA-256 of the canonical JSON of `config`. Canonical JSON
 * sorts object keys recursively and drops `undefined` members, so two callers
 * that build the same configuration in a different key order get the same hash.
 * Callers may pass an explicit `configHash` (e.g. a hash computed by an external
 * runner), but when absent it is derived from `config`.
 */

/** JSON object as stored in the registry's JSON columns. */
export type JsonObject = Record<string, unknown>;

export interface ExperimentRegistryEntry {
  id: string;
  runId: string;
  hypothesisId: string | null;
  experimentId: string | null;
  codeVersion: string;
  /** Lowercase hex sha256 of the canonical configuration document. */
  configHash: string;
  /** Data cut-off, `YYYY-MM-DD`. */
  dataAsOf: string;
  universeSnapshot: JsonObject;
  seed: number;
  config: JsonObject;
  /** ISO-8601 timestamp (repository contract; SQLite stores epoch millis). */
  createdAt: string;
}

export interface RegisterExperimentInput {
  /** Caller-minted run identity; unique across the registry. */
  runId: string;
  hypothesisId?: string | null;
  experimentId?: string | null;
  /** Engine/code version that produced the run. */
  codeVersion: string;
  /** Data cut-off, `YYYY-MM-DD` or any string that starts with that date. */
  dataAsOf: string;
  /** Instruments/markets the run traded; defaults to `{}`. */
  universeSnapshot?: JsonObject;
  /** RNG seed; defaults to 0 (deterministic engines). */
  seed?: number;
  /** Configuration document that defines the run. */
  config: JsonObject;
  /** Pre-computed hash; derived from `config` when omitted. */
  configHash?: string | null;
}

export interface RegisterExperimentResult {
  entry: ExperimentRegistryEntry;
  /** True when this call inserted the row, false when it deduplicated. */
  created: boolean;
}

export interface ListRegistryOptions {
  experimentId?: string;
  hypothesisId?: string;
  /** Maximum number of rows; defaults to 50. */
  limit?: number;
  /** Rows to skip; defaults to 0. */
  offset?: number;
}

/* -------------------------------------------------------------------------- */
/* Canonical JSON + content hash                                               */
/* -------------------------------------------------------------------------- */

/**
 * Recursively sorts object keys and drops `undefined` members so that the
 * serialisation of a configuration is independent of how it was built.
 * Throws on values JSON cannot represent (functions, symbols, NaN, cycles)
 * instead of silently hashing an ambiguous document.
 */
function canonicalize(value: unknown, seen: Set<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error("Cannot canonicalise a non-finite number");
      }
      return value;
    case "undefined":
      return undefined;
    case "object": {
      if (value instanceof Date) return value.toISOString();
      if (seen.has(value)) throw new Error("Cannot canonicalise a circular structure");
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return value.map((item) => canonicalize(item, seen) ?? null);
        }
        const record = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
          const normalized = canonicalize(record[key], seen);
          if (normalized !== undefined) sorted[key] = normalized;
        }
        return sorted;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new Error(`Cannot canonicalise a value of type "${typeof value}"`);
  }
}

/** Canonical JSON: sorted keys, no `undefined`, deterministic across callers. */
export function canonicalJson(value: unknown): string {
  const normalized = canonicalize(value, new Set());
  if (normalized === undefined) throw new Error("Cannot canonicalise an undefined document");
  return JSON.stringify(normalized);
}

/** SHA-256 (lowercase hex) of the canonical JSON of `config`. */
export function computeConfigHash(config: unknown): string {
  return createHash("sha256").update(canonicalJson(config)).digest("hex");
}

/* -------------------------------------------------------------------------- */
/* Input normalisation                                                         */
/* -------------------------------------------------------------------------- */

/** Normalises a data cut-off to `YYYY-MM-DD`, rejecting anything else. */
export function normalizeDataAsOf(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(value.trim());
  const date = match?.[1];
  if (!date) throw new Error(`Invalid dataAsOf "${value}" (expected YYYY-MM-DD)`);
  return date;
}

/**
 * Round-trips a value through JSON so the stored document is exactly what a
 * reader will parse back (no `undefined`, no `Date` objects, no class instances).
 */
function normalizeJsonObject(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error(`${label} is not serialisable as JSON`);
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as JsonObject;
}

function toEntry(row: typeof experimentRegistry.$inferSelect): ExperimentRegistryEntry {
  return {
    id: row.id,
    runId: row.runId,
    hypothesisId: row.hypothesisId,
    experimentId: row.experimentId,
    codeVersion: row.codeVersion,
    configHash: row.configHash,
    dataAsOf: row.dataAsOf,
    universeSnapshot: row.universeSnapshot,
    seed: row.seed,
    config: row.config,
    createdAt: toIsoString(row.createdAt),
  };
}

/* -------------------------------------------------------------------------- */
/* Writes                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Registers a reproducible run, idempotently.
 *
 * The read-then-insert runs inside `BEGIN IMMEDIATE`, taking SQLite's write
 * lock for the whole check (the successor of `SELECT … FOR UPDATE` in the
 * Postgres era), so two concurrent registrations of the same triple cannot both
 * insert; the unique index on `(config_hash, data_as_of, seed)` is the backstop.
 *
 * A second registration with the same triple returns the original row
 * (`created: false`) — the content address wins over the new `runId`.
 */
export async function registerExperiment(
  db: Db,
  input: RegisterExperimentInput,
): Promise<RegisterExperimentResult> {
  const runId = input.runId.trim();
  if (runId.length === 0) throw new Error("runId must not be empty");
  const codeVersion = input.codeVersion.trim();
  if (codeVersion.length === 0) throw new Error("codeVersion must not be empty");

  const config = normalizeJsonObject(input.config, "config");
  const universeSnapshot = normalizeJsonObject(input.universeSnapshot ?? {}, "universeSnapshot");
  const dataAsOf = normalizeDataAsOf(input.dataAsOf);
  const seed = input.seed ?? 0;
  if (!Number.isInteger(seed)) throw new Error("seed must be an integer");
  const configHash = input.configHash?.trim() ? input.configHash.trim() : computeConfigHash(config);

  const result = await db.transaction(
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(experimentRegistry)
        .where(
          and(
            eq(experimentRegistry.configHash, configHash),
            eq(experimentRegistry.dataAsOf, dataAsOf),
            eq(experimentRegistry.seed, seed),
          ),
        )
        .limit(1);
      if (existing) return { entry: toEntry(existing), created: false };

      const [row] = await tx
        .insert(experimentRegistry)
        .values({
          runId,
          hypothesisId: input.hypothesisId ?? null,
          experimentId: input.experimentId ?? null,
          codeVersion,
          configHash,
          dataAsOf,
          universeSnapshot,
          seed,
          config,
        })
        .returning();
      if (!row) throw new Error("Failed to register experiment");
      return { entry: toEntry(row), created: true };
    },
    { behavior: "immediate" },
  );

  return result;
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                       */
/* -------------------------------------------------------------------------- */

/** Reads one registration by its run id, or null when it was never registered. */
export async function getByRunId(db: Db, runId: string): Promise<ExperimentRegistryEntry | null> {
  const [row] = await db
    .select()
    .from(experimentRegistry)
    .where(eq(experimentRegistry.runId, runId))
    .limit(1);
  return row ? toEntry(row) : null;
}

/** Lists registrations newest first, optionally filtered by experiment/hypothesis. */
export async function listRegistry(
  db: Db,
  options: ListRegistryOptions = {},
): Promise<ExperimentRegistryEntry[]> {
  const conditions = [
    options.experimentId ? eq(experimentRegistry.experimentId, options.experimentId) : undefined,
    options.hypothesisId ? eq(experimentRegistry.hypothesisId, options.hypothesisId) : undefined,
  ].filter((condition) => condition !== undefined);

  const rows = await db
    .select()
    .from(experimentRegistry)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(experimentRegistry.createdAt), desc(experimentRegistry.id))
    .limit(options.limit ?? 50)
    .offset(options.offset ?? 0);
  return rows.map(toEntry);
}
