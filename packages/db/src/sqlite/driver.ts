import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isBusyError as sharedIsBusyError } from "./busy";

/**
 * SQLite transport used by the Node server, scripts and tests.
 *
 * `node:sqlite` ships with Node 24 (zero native dependencies, no build script),
 * so the server opens the same engine the desktop/mobile shells bundle. The
 * drizzle adapter on top is `sqlite-proxy`: this module supplies the callback
 * that turns drizzle's `(sql, params, method)` calls into synchronous
 * `node:sqlite` statement calls.
 */

export interface SqliteTarget {
  readonly kind: "memory" | "file";
  /** Absolute file path, or `null` for an in-memory database. */
  readonly path: string | null;
}

/**
 * Repository root marker. Relative `DATABASE_URL` paths are resolved against
 * the root (not the process cwd), so the API (`apps/api`), scripts
 * (`packages/db`) and `pnpm db:*` all open the same single database file.
 */
const WORKSPACE_MARKER = "pnpm-workspace.yaml";

function findRepositoryRoot(start: string): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(resolve(directory, WORKSPACE_MARKER))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(start);
    directory = parent;
  }
}

const REPOSITORY_ROOT = findRepositoryRoot(process.cwd());

/** Default on-disk location when `DATABASE_URL` is not set: `<repo>/.data/epoch.sqlite`. */
export const DEFAULT_SQLITE_PATH = resolve(REPOSITORY_ROOT, ".data/epoch.sqlite");

const PRAGMAS = [
  "journal_mode = WAL",
  "synchronous = NORMAL",
  "foreign_keys = ON",
  "busy_timeout = 5000",
  "cache_size = -64000",
  "temp_store = MEMORY",
  "mmap_size = 268435456",
  "wal_autocheckpoint = 1000",
] as const;

/** Busy/locked errors are retried so concurrent writers do not surface as 500s.
 *  The predicate is shared (`./busy`); only this statement-level schedule is local. */
const RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;

/** Result shape drizzle's sqlite-proxy callback must return. */
export interface SqliteProxyResult {
  rows: unknown[];
}

/** A prepared SQL statement executor: rows are arrays in select order. */
export type SqliteProxyCallback = (
  sql: string,
  params: unknown[],
  method: "run" | "get" | "all" | "values",
) => Promise<SqliteProxyResult>;

export interface SqliteConnection {
  readonly native: DatabaseSync;
  readonly target: SqliteTarget;
  /** Safe, password-free description for logs. */
  readonly describe: string;
  /** drizzle sqlite-proxy callback. */
  readonly proxy: SqliteProxyCallback;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Parses `DATABASE_URL` into a SQLite target.
 *
 * Supported forms:
 * - `sqlite://:memory:`, `:memory:` — throwaway in-memory database (tests)
 * - `sqlite://<path>`, `sqlite:<path>` — file database
 * - `sqlite://` — default `<repo>/.data/epoch.sqlite`
 * - a bare filesystem path — file database (relative to the repo root)
 *
 * Relative paths resolve against the repository root rather than the process
 * cwd: `pnpm db:reset` runs in `packages/db` while the API runs in `apps/api`,
 * and both must open the same file.
 *
 * Postgres/PGlite URLs fail loudly instead of silently opening a wrong local
 * file: the whole point of a single-engine store.
 */
export function resolveSqliteTarget(rawUrl?: string): SqliteTarget {
  const url = rawUrl?.trim() || "sqlite://";

  if (url === ":memory:" || url === "sqlite://:memory:" || url === "sqlite::memory:") {
    return { kind: "memory", path: null };
  }

  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    throw new Error(
      `Unsupported DATABASE_URL "${url}": Postgres is retired (docs/design/database.md). Use sqlite://<path>.`,
    );
  }
  if (url.startsWith("pglite://")) {
    throw new Error(
      `Unsupported DATABASE_URL "${url}": PGlite is retired (docs/design/database.md). Use sqlite://<path>.`,
    );
  }

  if (url.startsWith("sqlite://")) {
    const rest = url.slice("sqlite://".length);
    return rest === "" ? { kind: "file", path: DEFAULT_SQLITE_PATH } : fileTarget(rest);
  }
  if (url.startsWith("sqlite:")) {
    const rest = url.slice("sqlite:".length).replace(/^\/\//, "");
    return rest === "" ? { kind: "file", path: DEFAULT_SQLITE_PATH } : fileTarget(rest);
  }

  return fileTarget(url);
}

function fileTarget(rawPath: string): SqliteTarget {
  const path = isAbsolute(rawPath) ? rawPath : resolve(REPOSITORY_ROOT, rawPath);
  return { kind: "file", path };
}

/** Opens (and if needed creates) the SQLite database and applies the PRAGMAs. */
export function openSqliteConnection(rawUrl?: string): SqliteConnection {
  const target = resolveSqliteTarget(rawUrl);

  if (target.path) {
    mkdirSync(dirname(target.path), { recursive: true });
  }

  const native = new DatabaseSync(target.path ?? ":memory:");
  for (const pragma of PRAGMAS) {
    // In-memory databases silently ignore the file-only pragmas (WAL, mmap).
    native.exec(`PRAGMA ${pragma}`);
  }

  const proxy: SqliteProxyCallback = async (sql, params, method) => {
    const statement = native.prepare(sql);
    return withBusyRetry(() => {
      if (method === "run") {
        statement.run(...(params as never[]));
        return { rows: [] };
      }
      if (method === "get") {
        const row = statement.get(...(params as never[])) as Record<string, unknown> | undefined;
        return { rows: row ? Object.values(row) : [] };
      }
      // "all" and "values": drizzle expects positional arrays.
      const rows = statement.all(...(params as never[])) as Record<string, unknown>[];
      return { rows: rows.map((row) => Object.values(row)) };
    });
  };

  return {
    native,
    target,
    describe: target.path ? `sqlite://${target.path}` : "sqlite://:memory:",
    proxy,
    ping: async () => {
      const row = native.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      return row?.ok === 1;
    },
    close: async () => {
      try {
        if (target.path) native.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        // Checkpoint is best-effort; closing must still happen.
      }
      native.close();
    },
  };
}

async function withBusyRetry<T>(operation: () => T): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isBusyError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function isBusyError(error: unknown): boolean {
  return sharedIsBusyError(error);
}
