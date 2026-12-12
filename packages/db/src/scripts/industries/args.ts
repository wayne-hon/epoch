/**
 * `db:sync-industries` argument parsing.
 *
 * Defaults live here and nowhere else so the runner only ever reads a validated
 * `IndustrySyncOptions`. Throwing (rather than exiting) keeps the parser unit-
 * testable; the entry script prints the message plus `USAGE` and exits 1.
 */

/** Minimum pause between two industry requests (the vendor's host floor is 500ms). */
export const INDUSTRY_SYNC_DEFAULT_INTERVAL_MS = 500;

export interface IndustrySyncOptions {
  /** Only the first N industries (0 = all). */
  limit: number;
  dryRun: boolean;
  force: boolean;
  /** Pause between two industry requests; floored at the vendor's 500ms. */
  intervalMs: number;
}

/** CLI usage text; printed on `--help` and on a parse error. */
export const INDUSTRY_SYNC_USAGE = `Usage: pnpm db:sync-industries -- [options]

Options:
  --limit N    only sync the first N industries (0 = all, the default)
  --dry-run    fetch and map, but do not write to the database
  --force      bypass the interface layer TTL cache (fresh vendor read)
  --help       show this text

Environment: DATABASE_URL (default sqlite://<repo>/.data/epoch.sqlite),
BY_API_KEY (loaded from .epoch/secret.json by loadRootEnv).
Run migrations first when the table is missing: pnpm db:migrate.`;

/**
 * Parse `db:sync-industries` argv.
 *
 * Returns `null` for `--help` (nothing to run). Both `--limit 5` and
 * `--limit=5` are accepted; an unknown flag is an error rather than being
 * ignored, so a typo cannot silently turn into a full-market run.
 */
export function parseIndustrySyncArgs(argv: readonly string[]): IndustrySyncOptions | null {
  let limit = 0;
  let dryRun = false;
  let force = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--help" || arg === "-h") return null;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    const inlineLimit = /^--limit=(.*)$/.exec(arg);
    if (arg === "--limit" || inlineLimit !== null) {
      const raw = inlineLimit === null ? argv[index + 1] : inlineLimit[1];
      if (inlineLimit === null) index += 1;
      const parsed = raw === undefined ? Number.NaN : Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--limit expects a non-negative integer, got "${raw ?? ""}"`);
      }
      limit = parsed;
      continue;
    }
    throw new Error(`unknown option "${arg}"`);
  }

  return {
    limit,
    dryRun,
    force,
    intervalMs: INDUSTRY_SYNC_DEFAULT_INTERVAL_MS,
  };
}
