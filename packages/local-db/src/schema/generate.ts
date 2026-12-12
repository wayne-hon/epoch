/**
 * Derives the edge schema (`src/schema.sql`) from the single main-DB baseline.
 *
 * The edge is a *cache*, not a second product database, so it must never grow
 * its own hand-maintained copy of shared tables: the moment a column name or a
 * constraint drifts, `installPack` writes rows the server cannot read back and
 * the migration bug ships silently. Instead we copy the exact DDL of the two
 * tables the edge needs (`instruments`, `candles`) out of
 * `packages/db/drizzle/0000_pink_wilson_fisk.sql` — the same file the desktop
 * and server open — and append the one edge-only bookkeeping table
 * (`local_packs`).
 *
 * The committed `schema.sql` is generated, and `src/__tests__/schema.test.ts`
 * re-runs this function against the baseline so drift fails a test rather than
 * a user install.
 */

/** Workspace-relative path of the main-DB SQLite baseline (for docs and scripts). */
export const MAIN_BASELINE_PATH = "packages/db/drizzle/0000_pink_wilson_fisk.sql";

/** Tables the edge needs. Everything else in the baseline stays server-only. */
export const EDGE_TABLES = ["instruments", "candles"] as const;

export type EdgeTable = (typeof EDGE_TABLES)[number];

/**
 * Edge-only DDL. `local_packs` records which packs were installed (by content
 * address) so reinstalling the same pack is a no-op; it has no server-side
 * counterpart and is not generated from the baseline.
 *
 * Columns: `symbols` is a JSON array of the pack's symbol strings, `as_of` is
 * the pack header's PIT marker, `installed_at` is epoch milliseconds.
 */
export const LOCAL_PACKS_DDL = `-- Edge-only bookkeeping: one row per installed pack, keyed by pack id and
-- content-addressed by sha256. Not generated from the main-DB baseline.
CREATE TABLE IF NOT EXISTS \`local_packs\` (
\t\`pack_id\` text PRIMARY KEY NOT NULL,
\t\`sha256\` text NOT NULL,
\t\`symbols\` text NOT NULL,
\t\`as_of\` text,
\t\`row_count\` integer NOT NULL,
\t\`bytes\` integer NOT NULL,
\t\`installed_at\` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS \`local_packs_sha256_idx\` ON \`local_packs\` (\`sha256\`);`;

const SCHEMA_HEADER = `-- GENERATED FILE — do not edit by hand.
--
-- Source of truth: packages/db/drizzle/0000_pink_wilson_fisk.sql, the single
-- main-DB SQLite baseline. The edge only needs \`instruments\` and \`candles\`;
-- their DDL is copied statement-for-statement from that baseline so column
-- names, types, defaults, CHECK constraints and the \`WITHOUT ROWID\`
-- clustering can never drift from the server. \`local_packs\` is edge-only.
--
-- Regenerate: pnpm --filter @epoch/local-db build:schema
-- Drift guard: src/__tests__/schema.test.ts regenerates and compares.`;

/** Remove the leading `--` comment block a drizzle statement may carry. */
function stripLeadingComments(statement: string): string {
  const lines = statement.split(/\r?\n/);
  const body: string[] = [];
  let inComment = true;
  for (const line of lines) {
    if (inComment && /^\s*--/.test(line)) continue;
    inComment = false;
    body.push(line);
  }
  return body.join("\n").trim();
}

/** Split a drizzle migration on its `--> statement-breakpoint` markers. */
function splitStatements(baselineSql: string): string[] {
  return baselineSql
    .split("--> statement-breakpoint")
    .map(stripLeadingComments)
    .filter((statement) => statement.length > 0);
}

/**
 * Make the copied DDL re-runnable. The baseline is a one-shot migration; the
 * edge may open a database that already has the tables (normal case) or one
 * left half-initialised by a crash on first launch, so the generated schema is
 * idempotent. Everything else is preserved verbatim.
 */
function idempotent(statement: string): string {
  const table = /^CREATE TABLE `/i.exec(statement);
  if (table) return statement.replace(/^CREATE TABLE `/i, "CREATE TABLE IF NOT EXISTS `");
  const index = /^CREATE (?:UNIQUE )?INDEX `/i.exec(statement);
  if (index) {
    return statement.replace(/^CREATE ((?:UNIQUE )?INDEX) `/i, "CREATE $1 IF NOT EXISTS `");
  }
  return statement;
}

/**
 * Render `schema.sql` from the main baseline.
 *
 * @throws {Error} when the baseline no longer contains a table or index the
 * edge depends on — a loud failure is the point, silence would ship a broken
 * cache.
 */
export function generateSchemaSql(baselineSql: string): string {
  const statements = splitStatements(baselineSql);
  if (statements.length === 0) {
    throw new Error("generateSchemaSql: baseline contains no SQL statements");
  }

  const blocks: string[] = [];
  for (const table of EDGE_TABLES) {
    const create = statements.find((statement) =>
      statement.startsWith(`CREATE TABLE \`${table}\` (`),
    );
    if (!create) {
      throw new Error(`generateSchemaSql: baseline has no CREATE TABLE for "${table}"`);
    }
    blocks.push(idempotent(create));

    const indexes = statements.filter((statement) =>
      new RegExp(`^CREATE (?:UNIQUE )?INDEX \`${table}_`).test(statement),
    );
    if (indexes.length === 0) {
      throw new Error(`generateSchemaSql: baseline has no index for "${table}"`);
    }
    blocks.push(...indexes.map(idempotent));
  }

  return `${[SCHEMA_HEADER, ...blocks, LOCAL_PACKS_DDL].join("\n\n")}\n`;
}
