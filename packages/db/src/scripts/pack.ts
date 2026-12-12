import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDatabase } from "../client";
import { loadRootEnv } from "../load-env";
import { type CliOptions, describeError, parseCli, USAGE } from "./pack/args";
import { buildPack, buildUniversePacks } from "./pack/build";
import { buildDailyPack } from "./pack/daily";

export type {
  BuildPackOptions,
  BuildUniverseOptions,
  SkippedSymbol,
  UniverseBuildSummary,
  UniversePackEntry,
} from "./pack/build";
export { buildPack, buildUniversePacks } from "./pack/build";
export type { BuildDailyPackOptions, DailyPackSummary } from "./pack/daily";
export { buildDailyPack } from "./pack/daily";
export type { PackBuildSummary, PackMetadata } from "./pack/write";

/**
 * Builds `.epochpack` files (plus same-name `.json` manifest sidecars) from the
 * rows stored in SQLite. Three modes share one read → encode → write core
 * (`./pack/write`); `./pack/args` parses the flags, `./pack/build` holds the
 * `--symbol` / `--universe` modes and `./pack/daily` the `--kind daily` mode.
 * The re-exports above are the public `@epoch/db/scripts/pack` subpath
 * (package.json) used by the API tests; docs/subsystems/script-layout.md maps it.
 *
 * ```bash
 * # 1) single symbol / explicit symbol list (unchanged behaviour)
 * pnpm packs:build -- --symbol 600519.SH --from 2018-01-01 --to 2025-12-31 --out data/packs
 * # 2) whole market: one pack per instrument, skipping symbols with no bars
 * pnpm packs:build -- --universe cn --from 2022-01-01 --to 2026-12-03 --out data/packs
 * # 3) daily increment: every instrument's bar for one day, one pack per day
 * pnpm packs:build -- --universe cn --kind daily --date 2026-12-03 --out data/packs
 * ```
 *
 * Rules that matter:
 *
 * - **Read-only on the database.** Only SELECTs, so it can run next to the dev
 *   API against the same WAL database (docs/design/database.md).
 * - **Deterministic pack bytes.** The header keeps `asOf` but leaves `createdAt`
 *   null and rows are sorted/deduped by `encodePack`, so the same range over
 *   unchanged data yields the same sha256 (content address).
 * - **Idempotent output.** Same arguments → same file name → overwritten in
 *   place via `*.part` + rename, so a crashed run never leaves a torn pack.
 * - **Units.** `candles` holds prices in quote currency and volume in shares;
 *   `encodePack` applies the fixed-point price scale itself (CNY → int32 cents
 *   at scale 100) and this code converts shares to lots (手) via
 *   `round(shares / lotSize)` before encoding.
 * - **Universe mode is one pack per symbol, not one for the market**, so the
 *   unit of update stays as small as the unit of interest and reruns only
 *   rewrite changed symbols (docs/design/embedded-db.md).
 * - **`--kind daily` is a day-major v2 pack (`EPOCHD`)**: one shared symbol
 *   table and global columns instead of a 1-row chunk per symbol (~88 B ×
 *   symbols of overhead; v2 measures ~100 KB where v1 needed ~1.19 MB for
 *   5,000 symbols). `--symbol` / `--universe` stay on v1 (`EPOCHP`).
 */

async function main(): Promise<void> {
  loadRootEnv();

  let cli: CliOptions | null;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`[packs] ${describeError(error)}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (!cli) return;

  const handle = await createDatabase();
  try {
    console.log(`[packs] database: ${handle.describe()}`);
    if (cli.mode === "symbol") {
      const summary = await buildPack({
        db: handle.db,
        symbols: cli.symbols,
        from: cli.from,
        to: cli.to,
        outDir: cli.outDir,
        interval: cli.interval,
        codec: cli.codec,
        level: cli.level,
        log: (line) => console.log(line),
      });
      console.log(`[packs] summary ${JSON.stringify(summary)}`);
      return;
    }
    if (cli.mode === "universe") {
      const summary = await buildUniversePacks({
        db: handle.db,
        market: cli.market,
        from: cli.from,
        to: cli.to,
        outDir: cli.outDir,
        interval: cli.interval,
        codec: cli.codec,
        level: cli.level,
        limit: cli.limit,
        log: (line) => console.log(line),
      });
      // Keep stdout bounded: detail lives in the universe manifest sidecar.
      const { packs, skipped, ...totals } = summary;
      console.log(
        `[packs] summary ${JSON.stringify({ ...totals, built: packs.length, skipped: skipped.length })}`,
      );
      return;
    }
    const summary = await buildDailyPack({
      db: handle.db,
      market: cli.market,
      date: cli.date,
      outDir: cli.outDir,
      interval: cli.interval,
      codec: cli.codec,
      level: cli.level,
      limit: cli.limit,
      log: (line) => console.log(line),
    });
    console.log(`[packs] summary ${JSON.stringify(summary)}`);
  } finally {
    await handle.close();
  }
}

/** True only when this file is the process entrypoint (not an import from tests). */
function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolve(entry)).href.toLowerCase() === import.meta.url.toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main().catch((error: unknown) => {
    console.error(`[packs] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
