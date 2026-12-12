/**
 * `@epoch/core/data-packs` — the `.epochpack` container.
 *
 * Two layouts share one preamble/codec convention:
 *
 * - **v1 (`EPOCHP`, `encodePack`/`decodePack`)** — symbol-chunked, compressed,
 *   partially readable. The format for per-symbol histories and universe packs.
 * - **v2 (`EPOCHD`, `encodeDailyPack`/`decodeDailyPack`)** — day-major, one
 *   trading day per file, no chunk headers. The format for daily snapshot /
 *   incremental packs; see `docs/design/embedded-db.md`.
 *
 * Node-only (it uses `node:zlib`), and therefore intentionally *not* re-exported
 * from the package root, which must stay isomorphic. Consumers are the packing
 * job, the downloader/cache and the local query layer — all Node processes. A
 * subpath export (`"./data-packs"`) can be added to `packages/core/package.json`
 * when a consumer outside the workspace needs it.
 *
 * ```ts
 * const pack = encodePack(rows, { symbols, codec: "zstd", asOf: "2026-12-03" });
 * const read = decodePack(pack);
 * const bars = readSymbolBars(read, "600519.SH", { fromDay, toDay });
 *
 * const daily = encodeDailyPack(dayRows, { symbols, day: "2026-12-03", market: "cn" });
 * const snapshot = decodeDailyPack(daily);
 * const bar = readDailyBar(snapshot, "600519.SH");
 * ```
 *
 * See `docs/design/embedded-db.md` and `docs/design/embedded-db.md` for
 * the layouts, the measured sizes and the distribution plan.
 */

export {
  codecToId,
  compressColumn,
  decompressColumn,
  idToCodec,
  isPackCodec,
  PACK_CODEC_IDS,
} from "./codec";
export {
  DAILY_COLUMN_SPECS,
  DAILY_COLUMNS,
  DAILY_HEADER_FORMAT,
  DAILY_MAGIC,
  DAILY_PACK_VERSION,
  DAILY_PRICE_SCALE,
  DAILY_TIME_UNIT,
  type DailyBar,
  type DailyBarInput,
  type DailyColumnInfo,
  type DailyColumnKind,
  type DailyColumnName,
  type DailyColumnRole,
  type DailyColumnSpec,
  type DailyPack,
  type DailyPackHeader,
  type DailyPackIndex,
  type DailySymbol,
  type DailySymbolInput,
  decodeDailyPack,
  decodeDailyPackHeader,
  type EncodeDailyPackOptions,
  encodeDailyPack,
  readAllDailyBars,
  readDailyBar,
} from "./daily";
export {
  decodePack,
  decodePackHeader,
  type Pack,
  type PackIndex,
  readAllBars,
  readColumn,
  readSymbolBars,
} from "./decode";
export { packMatchesSha256, packSha256 } from "./digest";
export { encodePack } from "./encode";
export {
  dayToIsoDate,
  type EncodePackOptions,
  formatBytes,
  isoDateToDay,
  PACK_CHUNK_PREFIX_BYTES,
  PACK_CHUNK_VERSION,
  PACK_COLUMN_ENTRY_BYTES,
  PACK_COLUMN_SPECS,
  PACK_COLUMNS,
  PACK_DEFAULT_CODEC,
  PACK_FORMAT_VERSION,
  PACK_HEADER_MAGIC,
  PACK_MAGIC,
  PACK_PREAMBLE_BYTES,
  PACK_PRICE_SCALE,
  PACK_PRODUCER,
  PACK_SUPPORTED_PRICE_SCALES,
  PACK_TIME_UNIT,
  type PackBar,
  type PackBarInput,
  type PackChunk,
  type PackChunkInfo,
  type PackCodec,
  type PackColumnKind,
  type PackColumnName,
  type PackColumnSpec,
  type PackErrorCode,
  PackFormatError,
  type PackHeader,
  type PackPriceScale,
  type RowRange,
  type SymbolBarRange,
} from "./types";
