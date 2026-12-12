import { rmSync } from "node:fs";
import { sql } from "drizzle-orm";
import { createDatabase, type DatabaseHandle } from "../client";
import { loadRootEnv } from "../load-env";
import { seedDatabase } from "../seed/task";
import { resolveSqliteTarget } from "../sqlite/driver";

loadRootEnv();

/**
 * CLI entry: `pnpm db:reset`.
 *
 * Rebuilds the SQLite database from scratch: the file (plus its WAL sidecars)
 * is removed, migrations are re-applied, and the deterministic demo universe is
 * re-seeded. That is the SQLite equivalent of the old
 * `TRUNCATE … RESTART IDENTITY CASCADE` — simpler and guaranteed to leave no
 * stale schema behind. In-memory databases are just migrated + seeded.
 *
 * If another process (e.g. the running dev API) has the database open, Windows
 * refuses to delete the file. In that case the tables are cleared in
 * foreign-key-safe order instead, so `db:reset` still works while `pnpm dev` is
 * up; stop the dev server for a byte-level fresh file.
 */

const TABLES_IN_DELETE_ORDER = [
  "agent_compactions",
  "agent_messages",
  "agent_sessions",
  // Evidence tables first: the registry references experiments/hypotheses with
  // SET NULL, so it must be cleared before them.
  "experiment_registry",
  "audit_log",
  "strategy_graveyard",
  "strategy_state",
  "research_gates",
  "research_trials",
  "research_experiments",
  "research_hypotheses",
  "watchlist_items",
  "watchlists",
  "daily_reviews",
  "candles",
  "instruments",
  "verifications",
  "accounts",
  "sessions",
  "users",
] as const;

async function clearAllTables(handle: DatabaseHandle): Promise<void> {
  for (const table of TABLES_IN_DELETE_ORDER) {
    await handle.db.run(sql.raw(`DELETE FROM "${table}"`));
  }
}

const target = resolveSqliteTarget(process.env.DATABASE_URL ?? "sqlite://");
let removedFile = false;
if (target.kind === "file" && target.path) {
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${target.path}${suffix}`, { force: true });
    }
    removedFile = true;
    console.log(`[reset] removed ${target.path}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    console.warn(
      `[reset] could not remove ${target.path} (${code}); a dev server probably has it open — clearing tables instead.`,
    );
  }
}

const handle = await createDatabase({ migrate: process.env.RUN_MIGRATIONS !== "false" });

try {
  console.log(`[reset] resetting ${handle.describe()}`);
  if (!removedFile && target.kind === "file") await clearAllTables(handle);
  const result = await seedDatabase(handle.db, { log: (line) => console.log(line) });
  console.log(`[reset] complete: ${result.instruments} instruments, ${result.candles} candles`);
} finally {
  await handle.close();
}
