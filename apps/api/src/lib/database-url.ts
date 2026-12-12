import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Resolve a relative `sqlite://` URL against the repository root.
 *
 * `createDatabase` resolves relative paths against `process.cwd()`, but `pnpm
 * --filter @epoch/api start` runs with `apps/api` as the cwd — the API used to
 * open a stale `apps/api/.data/epoch.sqlite` instead of the root database. The
 * walk-up makes the default path deterministic regardless of the starter.
 */
export function resolveDatabaseUrl(url: string, start = process.cwd()): string {
  const prefix = "sqlite://";
  if (!url.startsWith(prefix)) return url;
  const target = url.slice(prefix.length);
  if (target.length === 0 || target.startsWith(":memory:")) return url;
  if (isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target)) return url;

  let directory = resolve(start);
  for (;;) {
    if (
      existsSync(join(directory, "pnpm-workspace.yaml")) ||
      existsSync(join(directory, ".epoch"))
    ) {
      return `${prefix}${join(directory, target).replaceAll("\\", "/")}`;
    }
    const parent = dirname(directory);
    if (parent === directory) return url;
    directory = parent;
  }
}
