import type { DatabaseSync } from "node:sqlite";
import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { migrate } from "drizzle-orm/sqlite-proxy/migrator";

/**
 * Applies the drizzle-kit generated SQLite migrations.
 *
 * Uses the official `drizzle-orm/sqlite-proxy` migrator for journal/hash
 * bookkeeping, but executes its statement list itself: the proxy migrator only
 * hands us SQL strings, so we run them inside one `BEGIN IMMEDIATE` transaction
 * (SQLite DDL is transactional) through the native connection. That is the
 * SQLite equivalent of the `SELECT … FOR UPDATE` serialisation the Postgres
 * migrations relied on at boot: a concurrent boot either waits on the write
 * lock or sees the migration already recorded.
 *
 * The migrations table is pre-created with an autoincrementing integer key so
 * the proxy migrator's default `SERIAL` DDL is never used (SQLite has no
 * `SERIAL`; it would silently create a nullable non-rowid primary key).
 */
export const MIGRATIONS_TABLE = "__drizzle_migrations";

export async function migrateSqlite<TSchema extends Record<string, unknown>>(
  native: DatabaseSync,
  db: SqliteRemoteDatabase<TSchema>,
  migrationsFolder: string,
): Promise<void> {
  native.exec(
    `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash text NOT NULL,
      created_at numeric
    )`,
  );

  await migrate(
    db,
    async (statements) => {
      if (statements.length === 0) return;
      native.exec("BEGIN IMMEDIATE");
      try {
        for (const statement of statements) native.exec(statement);
        native.exec("COMMIT");
      } catch (error) {
        try {
          native.exec("ROLLBACK");
        } catch {
          // The transaction may already be gone; the original error matters.
        }
        throw error;
      }
    },
    { migrationsFolder, migrationsTable: MIGRATIONS_TABLE },
  );
}
