import { createDatabase, type DatabaseHandle } from "../client";
import { loadRootEnv } from "../load-env";

loadRootEnv();

/**
 * CLI entry: `pnpm db:migrate`.
 *
 * Applies the generated SQLite baseline (and any later migration) to the
 * database selected by `DATABASE_URL`, creating the file and its PRAGMAs first.
 */
const handle: DatabaseHandle = await createDatabase({
  migrate: process.env.RUN_MIGRATIONS !== "false",
});

try {
  console.log(`[db] migrations applied — ${handle.describe()}`);
} finally {
  await handle.close();
}
