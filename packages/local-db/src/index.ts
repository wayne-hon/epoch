/**
 * `@epoch/local-db` — the edge-side SQLite cache.
 *
 * Node implementation of the layer the desktop (Tauri) and mobile (Capacitor)
 * shells will call through a thin bridge: open the local file, install a
 * downloaded `.epochpack` behind a SHA-256 check, report coverage, prune the hot
 * window. It uses `node:sqlite` only — no drizzle, no native add-on — so the
 * same logic runs under `node --test`, a CLI tool, and eventually an embedded
 * Node runtime.
 *
 * ```ts
 * const db = openLocalDb({ path: join(appData, "epoch", "local.sqlite") });
 * const result = installPack(db, downloadedPackPath, { expectedSha256 });
 * const stats = dbStats(db);
 * pruneHotWindow(db, { maxAgeDays: 365, maxBytes: 200 * 1024 * 1024 });
 * ```
 *
 * See `packages/local-db/README.md` for the schema/drift story and the gaps the
 * native shells still have to cover.
 */

export { LocalDbError, type LocalDbErrorCode } from "./errors.ts";
export {
  type InstallPackOptions,
  type InstallPackResult,
  installPack,
  PACK_CANDLE_INTERVAL,
  type PackSidecar,
} from "./install.ts";
export {
  type InferredInstrument,
  inferInstrument,
  instrumentColumns,
  type LocalMarket,
} from "./instruments.ts";
export {
  applyLocalPragmas,
  assertLocalSchema,
  closeLocalDb,
  initializeSchema,
  LOCAL_PRAGMAS,
  LOCAL_SCHEMA_VERSION,
  localSchemaSql,
  type OpenLocalDbOptions,
  openLocalDb,
} from "./open.ts";
export {
  type PruneHotWindowOptions,
  type PruneHotWindowResult,
  pruneHotWindow,
} from "./prune.ts";
export { type DbStats, dbStats } from "./stats.ts";
