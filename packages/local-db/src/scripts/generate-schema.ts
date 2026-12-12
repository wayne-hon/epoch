/**
 * Regenerates `src/schema.sql` from the main-DB baseline.
 *
 * Run from `packages/local-db` (or via `pnpm --filter @epoch/local-db build:schema`):
 * `node src/scripts/generate-schema.ts`.
 *
 * Node 24 runs the TypeScript file directly through type stripping, which is
 * why this package needs no build tool for its schema script.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { generateSchemaSql, MAIN_BASELINE_PATH } from "../schema/generate.ts";

const here = dirname(fileURLToPath(import.meta.url));
/** `packages/local-db/src/scripts` → repo root is four levels up. */
const repoRoot = resolve(here, "../../../..");
const baselinePath = resolve(repoRoot, MAIN_BASELINE_PATH);
const outputPath = resolve(here, "../schema.sql");

const baselineSql = readFileSync(baselinePath, "utf8");
const schemaSql = generateSchemaSql(baselineSql);
const previous = (() => {
  try {
    return readFileSync(outputPath, "utf8");
  } catch {
    return null;
  }
})();

if (previous === schemaSql) {
  console.log(`schema.sql is up to date (${schemaSql.split("\n").length - 1} lines).`);
} else {
  writeFileSync(outputPath, schemaSql, "utf8");
  console.log(`wrote ${outputPath} (${schemaSql.split("\n").length - 1} lines).`);
}
