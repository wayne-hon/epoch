import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "dotenv";

function findRepoRoot(start: string): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(resolve(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(start);
    directory = parent;
  }
}

/**
 * Runtime secrets live outside `.env` so they can be rotated without touching
 * the process environment file, and so `git status` never sees them.
 *
 * Layout (created on startup, git-ignored):
 *
 *   .epoch/secret.json   flat `{ "VENDOR_API_KEY": "..." }` map
 *
 * Precedence: a real environment variable always wins over the file, so CI and
 * production can inject secrets without writing files.
 */
export interface EpochSecretLoadResult {
  directory: string;
  loaded: string[];
  skipped: string[];
  error: string | null;
}

export function epochDirectory(start: string = process.cwd()): string {
  return resolve(findRepoRoot(start), ".epoch");
}

/** Creates `.epoch/` if missing. Startup must not fail because it is absent. */
export function ensureEpochDirectory(start: string = process.cwd()): string {
  const directory = epochDirectory(start);
  mkdirSync(directory, { recursive: true });
  return directory;
}

/**
 * Loads `.epoch/secret.json` into `process.env` without overwriting variables
 * that are already set. Missing file is normal (local dev without paid keys).
 */
export function loadEpochSecrets(start: string = process.cwd()): EpochSecretLoadResult {
  const directory = ensureEpochDirectory(start);
  const file = resolve(directory, "secret.json");
  const result: EpochSecretLoadResult = { directory, loaded: [], skipped: [], error: null };

  if (!existsSync(file)) return result;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    result.error = "secret.json must contain a flat JSON object";
    return result;
  }

  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined && process.env[key] !== "") {
      result.skipped.push(key);
      continue;
    }
    process.env[key] = value.trim();
    result.loaded.push(key);
  }
  return result;
}

/**
 * Loads the repository-root `.env` (and a package-local override) plus
 * `.epoch/secret.json` for scripts and the API process. Next.js loads its own
 * environment.
 */
export function loadRootEnv(): void {
  const root = findRepoRoot(process.cwd());
  config({
    path: [resolve(root, ".env"), resolve(process.cwd(), ".env")],
    quiet: true,
  });
  const secrets = loadEpochSecrets(root);
  // A truncated or hand-edited secret.json used to fail silently: every vendor
  // endpoint then reported "no credential" with no hint why. Say it once.
  if (secrets.error !== null) {
    console.warn(`[env] .epoch/secret.json is invalid (${secrets.error}); secrets not applied`);
  }
}
