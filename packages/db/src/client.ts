import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { attachFeedTrace } from "./feed-trace";
import * as schema from "./schema";
import { openSqliteConnection, type SqliteConnection } from "./sqlite/driver";
import { migrateSqlite } from "./sqlite/migrator";
import type { Db } from "./types";

export type DatabaseDriver = "sqlite";

export interface CreateDatabaseOptions {
  /**
   * Defaults to `process.env.DATABASE_URL`, then to a package-local SQLite file.
   *
   * Accepted forms: `sqlite://<path>`, `sqlite://:memory:`, `:memory:`, or a
   * bare filesystem path. Postgres/PGlite URLs are rejected (docs/design/database.md).
   */
  url?: string;
  /** Apply pending migrations before resolving the handle. */
  migrate?: boolean;
  /** Kept for API compatibility; SQLite is a single in-process connection. */
  poolSize?: number;
  traceFeeds?: boolean;
  traceWarning?: () => void;
}

export interface DatabaseHandle {
  db: Db;
  driver: DatabaseDriver;
  /** Safe, password-free description for logs. */
  describe(): string;
  migrate(): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const MIGRATIONS_DIR = fileURLToPath(new URL("../drizzle", import.meta.url));

/**
 * Opens the SQLite database.
 *
 * - `sqlite://<path>` (or a bare path) opens a file-backed database and sets
 *   WAL / `synchronous=NORMAL` / `foreign_keys=ON` / `busy_timeout=5000` and the
 *   other PRAGMAs from `docs/design/database.md`.
 * - `sqlite://:memory:` opens a throwaway in-memory database (tests, benchmarks).
 *
 * The returned handle is driver-agnostic from the repositories' point of view:
 * they only ever see `Db`, the drizzle sqlite-proxy query builder.
 */
export async function createDatabase(options: CreateDatabaseOptions = {}): Promise<DatabaseHandle> {
  const url = options.url ?? process.env.DATABASE_URL ?? "sqlite://";
  const shouldMigrate = options.migrate ?? false;

  const connection = openSqliteConnection(url);
  const db = drizzle(connection.proxy, { schema });

  let detach: (() => void) | undefined;
  const handle: DatabaseHandle = {
    db: db as unknown as Db,
    driver: "sqlite",
    describe: () => connection.describe,
    migrate: async () => {
      await migrateSqlite(connection.native, db, MIGRATIONS_DIR);
    },
    ping: () => connection.ping(),
    close: () => {
      detach?.();
      return connection.close();
    },
  };

  if (shouldMigrate) {
    try {
      await handle.migrate();
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }
  }

  if (options.traceFeeds || process.env.EPOCH_JOB_RUN_ID) {
    try {
      detach = attachFeedTrace(
        handle.db,
        connection.native,
        process.env.EPOCH_JOB_RUN_ID,
        options.traceWarning ?? (() => console.warn("Feed ledger unavailable")),
      );
    } catch {
      await connection.close();
      throw new Error("Apply feed trace migration 0030 before enabling the feed ledger");
    }
  }
  return handle;
}

/** Re-exported for scripts/tests that need the raw native connection. */
export type { SqliteConnection };
