# @epoch/local-db — edge cache (install → verify → prune)

The SQLite layer that runs **inside** the desktop/mobile/CLI shell. It owns a
small, writable cache file (`<appData>/epoch/local.sqlite`), not the server
database: bars arrive as immutable `.epochpack` files, get verified against a
manifest SHA-256, are written in one transaction, and are pruned to a hot window.

Node implementation (`node:sqlite` + `@epoch/core/data-packs`) so the logic is
unit-testable and reusable by the CLI; the Tauri/Capacitor shells call the same
operations through their native SQLite bindings (see "Porting gaps" below).

```ts
import { openLocalDb, installPack, pruneHotWindow, dbStats } from "@epoch/local-db";

const db = openLocalDb({ path: join(appData, "epoch", "local.sqlite") });
installPack(db, downloadPath, { expectedSha256: manifest.sha256 });
dbStats(db); // { bytes, rows, symbols, oldestTs, newestTs, ... }
pruneHotWindow(db, { maxAgeDays: 365, maxBytes: 200 * 1024 * 1024 });
```

## Schema

`src/schema.sql` is **generated** from the main-DB baseline
(`packages/db/drizzle/0000_pink_wilson_fisk.sql`) — never hand-edited:

| table         | origin                            | notes                                                                                 |
| ------------- | --------------------------------- | ------------------------------------------------------------------------------------- |
| `instruments` | copied verbatim from the baseline | same columns/types/constraints as the server                                          |
| `candles`     | copied verbatim from the baseline | `WITHOUT ROWID`, PK `(instrument_id, interval, ts)`                                   |
| `local_packs` | edge-only                         | `pack_id` PK, `sha256`, `symbols` JSON, `as_of`, `row_count`, `bytes`, `installed_at` |

Regenerate after touching the baseline: `pnpm --filter @epoch/local-db build:schema`.
`src/__tests__/schema.test.ts` re-runs the generator and compares committed
`schema.sql`, then diffs `PRAGMA table_info` of both databases — drift fails a
test instead of shipping a cache the server cannot read.

PRAGMAs on open: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`,
`busy_timeout=5000`, `temp_store=MEMORY`.

## Install semantics

`installPack(db, filePath, options)`:

1. reads the pack and the `<name>.json` sidecar written by `packs:build`;
2. verifies `sha256` against `options.expectedSha256` or the sidecar —
   **fail-closed**: a pack without a trusted hash is rejected
   (`ERR_PACK_UNVERIFIED`) unless `allowUnverified: true`;
3. decodes/validates the container header (`decodePack`);
4. cross-checks sidecar `rowCount`/`symbols`/`bytes`/`asOf`/`formatVersion` against the header;
5. **idempotency**: if this sha256 is already recorded in `local_packs`, returns
   `{ skipped: true, rows: 0 }` and writes nothing (`force: true` overrides);
6. one `BEGIN IMMEDIATE` transaction: upsert `instruments` (minimal metadata,
   `ON CONFLICT(symbol) DO NOTHING`), upsert `candles` with prepared statements,
   record `local_packs`, commit — rollback on any error.

Units: pack volume is **lots (手)**, `candles.volume` is **shares**; install
multiplies by 100. Pack `ts` is a UTC epoch-day; `candles.ts` is epoch ms.

Symbols without an instrument get `name = symbol`, `market`/`exchange`/`currency`
inferred from the suffix (`SH/SS/SZ/BJ → cn/CNY`, `HK → hk/HKD`, else us/USD),
`asset_class = equity`, and `source = 'pack'` **only if that column exists**
(main DB has no `source` column today). Existing metadata is never overwritten.

## Prune semantics

`pruneHotWindow(db, { maxAgeDays, maxBytes })`:

1. **age** — `DELETE FROM candles WHERE ts < now − maxAgeDays × 86_400_000` (all intervals);
2. **capacity** — while `usedBytes > maxBytes`, evict _whole symbols_, stalest
   window first (`max(ts)` ascending), so no symbol ever keeps half a history.
   The freshest symbol is never evicted; if it alone exceeds the budget the
   result reports `overBudget: true`;
3. reports `expiredRows`, `evictedRows`, `evictedSymbols`, `freedPages`
   (`PRAGMA freelist_count` delta) and before/after `usedBytes`.

`bytes` in `dbStats` is `page_count × page_size` (includes freelist); pruning
moves pages to the freelist, it does not shrink the file — a maintenance
`VACUUM` is the caller's decision. `installPack(..., { force: true })` restores
an evicted pack from its file.

## Tests

`pnpm --filter @epoch/local-db test` — 29 tests over a real encoder: install
(2 symbols × 300 bars, units, idempotency, incremental merge, atomic rollback,
tamper/sha, sidecar, `source='pack'`, reopen), schema drift, and prune
(age, per-symbol capacity eviction, `overBudget`, force repair).

## Porting gaps (Tauri `rusqlite` / Capacitor SQLite)

The SQL and semantics port 1:1; these layers still need native code:

- **Tauri (rusqlite, Rust)**: expose `load_pack(path)` / `query_bars` commands;
  SHA-256 via a Rust crate (`sha2`) or verify in the JS layer before calling;
  `PRAGMA`/DDL identical. `node:sqlite` is Node-only, so the Rust command is the
  equivalent of `installPack` + `pruneHotWindow` (or ship the JS logic to a
  sidecar Node process).
- **Capacitor (`@capacitor-community/sqlite`)**: async API (`execute`/`query`),
  so `installPack` becomes async; transactions via `beginTransaction`/
  `commitTransaction`; no `node:zlib`, so zstd packs need `zstd-wasm` or the
  gzip/none codec (`.epochpack` header declares the codec).
- Both: `:memory:` databases ignore WAL; `PRAGMA journal_mode` returns `memory`.
- Both: keep the file single-writer; do not open the server's
  `.data/epoch.sqlite` (the dev API owns it).
- WAL files (`-wal`, `-shm`) must be moved/backed up together with the main file.
