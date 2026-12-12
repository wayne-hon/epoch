/**
 * Opening the edge database.
 *
 * The edge engine is the same SQLite Node ships (`node:sqlite`, `DatabaseSync`):
 * synchronous, zero dependencies, no native build step, and the same file format
 * the desktop (rusqlite) and mobile (Capacitor SQLite) shells can open later.
 * No drizzle here — the edge layer is a few hundred lines and every abstraction
 * costs startup time on a phone.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LocalDbError } from "./errors.ts";

/** Schema version written to `PRAGMA user_version` by {@link initializeSchema}. */
export const LOCAL_SCHEMA_VERSION = 1;

/**
 * PRAGMAs applied on every open (task contract).
 *
 * - `WAL` + `synchronous=NORMAL` give batched-pack installs one fsync per
 *   transaction instead of one per commit, which is the difference between
 *   ~1s and ~10s for a 750k-row market install.
 * - `foreign_keys=ON` makes the `candles → instruments` cascade real; an install
 *   that forgets to create instruments fails loudly instead of orphaning bars.
 * - `busy_timeout=5000` keeps a second process from failing instantly if the
 *   desktop shell and a CLI tool touch the same file.
 * - `temp_store=MEMORY` keeps prune/sort scratch space off the phone's storage.
 */
export const LOCAL_PRAGMAS = [
  "journal_mode = WAL",
  "synchronous = NORMAL",
  "foreign_keys = ON",
  "busy_timeout = 5000",
  "temp_store = MEMORY",
] as const;

/** Read `schema.sql` once per process; it is static generated content. */
let cachedSchema: string | null = null;

/** The committed, generated edge schema (tables `instruments`, `candles`, `local_packs`). */
export function localSchemaSql(): string {
  if (cachedSchema === null) {
    cachedSchema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
  }
  return cachedSchema;
}

/** Applies the connection PRAGMAs. Safe to call on an already-open handle. */
export function applyLocalPragmas(db: DatabaseSync): void {
  for (const pragma of LOCAL_PRAGMAS) {
    db.exec(`PRAGMA ${pragma}`);
  }
}

/**
 * Creates the edge tables if they are missing.
 *
 * Idempotent by construction: `schema.sql` is generated with `IF NOT EXISTS`,
 * and `user_version` records the layout so a future migration can tell an empty
 * cache from an outdated one.
 *
 * @returns `true` when the open call actually ran the DDL.
 */
export function initializeSchema(db: DatabaseSync): boolean {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  if (current >= LOCAL_SCHEMA_VERSION) return false;

  db.exec(localSchemaSql());
  db.exec(`PRAGMA user_version = ${LOCAL_SCHEMA_VERSION}`);
  return true;
}

export interface OpenLocalDbOptions {
  /** File path, or `":memory:"` (default) for a throwaway test cache. */
  path?: string;
  /** Set `false` to manage the schema yourself (e.g. read-only inspection). */
  applySchema?: boolean;
}

/**
 * Opens (creating if needed) an edge database and applies PRAGMAs + schema.
 *
 * Relative paths resolve against `process.cwd()`. Parent directories are
 * created so a first launch can point at `<appData>/epoch/local.sqlite`
 * without a separate bootstrap step. Never point this at the dev server's
 * `.data/epoch.sqlite`: the edge is a single-writer cache and opening the
 * server file here would fight the API process (see docs/design/database.md).
 */
export function openLocalDb(target: string | OpenLocalDbOptions = ":memory:"): DatabaseSync {
  const options: OpenLocalDbOptions = typeof target === "string" ? { path: target } : target;
  const rawPath = options.path ?? ":memory:";
  const isMemory = rawPath === ":memory:";
  const filePath = isMemory ? null : isAbsolute(rawPath) ? rawPath : resolve(rawPath);

  if (filePath !== null) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  const db = new DatabaseSync(filePath ?? ":memory:");
  applyLocalPragmas(db);
  if (options.applySchema !== false) initializeSchema(db);
  return db;
}

/** Checkpoints the WAL (best effort) and closes the handle. */
export function closeLocalDb(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // Checkpoint is best-effort (e.g. in-memory databases); close must still happen.
  }
  db.close();
}

/** Throws `ERR_LOCAL_SCHEMA` if the handle has not been initialised. */
export function assertLocalSchema(db: DatabaseSync): void {
  const row = db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('instruments', 'candles', 'local_packs')",
    )
    .get() as { n?: number } | undefined;
  if (Number(row?.n ?? 0) !== 3) {
    throw new LocalDbError(
      "ERR_LOCAL_SCHEMA",
      "local database is not initialised: call openLocalDb() or initializeSchema() first",
    );
  }
}
