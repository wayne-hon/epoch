/**
 * Prints the edge cache's footprint/coverage as JSON.
 *
 * ```sh
 * pnpm local:stats -- --db path/to/local.sqlite
 * pnpm --filter @epoch/local-db stats -- :memory:
 * ```
 *
 * With no argument it inspects an empty in-memory database, which is useful for
 * smoke-testing the schema but reports zeros.
 */

import { openLocalDb } from "../open.ts";
import { dbStats } from "../stats.ts";

const argv = process.argv.slice(2);
const flagIndex = argv.indexOf("--db");
const path =
  flagIndex >= 0 ? argv[flagIndex + 1] : argv.find((argument) => !argument.startsWith("--"));

const db = openLocalDb(path ?? ":memory:");
try {
  console.log(JSON.stringify({ path: path ?? ":memory:", stats: dbStats(db) }, null, 2));
} finally {
  db.close();
}
