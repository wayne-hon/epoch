/**
 * Column compression for `.epochpack`.
 *
 * `node:zlib` is a Node built-in, not a third-party dependency, so it is allowed
 * inside `@epoch/core` — but it is also the reason `data-packs` is a *Node-only*
 * corner of an otherwise isomorphic package. It is deliberately not re-exported
 * from the package root (`src/index.ts`): the browser bundle imports the root,
 * while packing and distribution run in the Node process. If a browser ever
 * needs to read a pack, the codec layer is the single seam to swap (or a
 * subpath export must be introduced so the bundler does not pull `node:zlib`).
 *
 * A frame is opened per column per chunk (~2500 rows × 4 B = 10 KB of raw input,
 * compressing to 3–6 KB), which is what allows reading one symbol without
 * touching the rest of the file. The cost is a few bytes of per-frame overhead
 * and losing cross-symbol context; the benchmark in
 * `docs/design/embedded-db.md` quantifies both.
 */

import { constants, gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { type PackCodec, PackFormatError } from "./types";

/** Wire ids for codecs; stable, part of the format. */
export const PACK_CODEC_IDS: Readonly<Record<PackCodec, number>> = {
  none: 0,
  zstd: 1,
  gzip: 2,
};

/** Codecs in id order, so `PACK_CODEC_ORDER[codecId]` is the inverse mapping. */
const PACK_CODEC_ORDER: readonly PackCodec[] = ["none", "zstd", "gzip"];

const ZSTD_MIN_LEVEL = 1;
const ZSTD_MAX_LEVEL = 22;
const ZSTD_DEFAULT_LEVEL = 3;
const GZIP_DEFAULT_LEVEL = 6;

/** Narrow a value to a known codec name. */
export function isPackCodec(value: unknown): value is PackCodec {
  return value === "none" || value === "zstd" || value === "gzip";
}

/** Map a codec name to its wire id. */
export function codecToId(codec: PackCodec): number {
  return PACK_CODEC_IDS[codec];
}

/** Map a wire id back to a codec name; `undefined` for unknown ids. */
export function idToCodec(id: number): PackCodec | undefined {
  return PACK_CODEC_ORDER[id];
}

/**
 * Compress one column buffer.
 *
 * `level` is validated per codec: zstd 1..22, gzip 0..9. `none` returns the
 * buffer unchanged (still a copy, so the result never aliases the input).
 */
export function compressColumn(codec: PackCodec, raw: Buffer, level?: number): Buffer {
  switch (codec) {
    case "none":
      return Buffer.from(raw);
    case "zstd": {
      const zstdLevel = level ?? ZSTD_DEFAULT_LEVEL;
      if (
        !Number.isInteger(zstdLevel) ||
        zstdLevel < ZSTD_MIN_LEVEL ||
        zstdLevel > ZSTD_MAX_LEVEL
      ) {
        throw new PackFormatError(
          "ERR_PACK_INPUT",
          `invalid zstd level ${level}: expected an integer in ${ZSTD_MIN_LEVEL}..${ZSTD_MAX_LEVEL}`,
        );
      }
      return zstdCompressSync(raw, {
        params: { [constants.ZSTD_c_compressionLevel]: zstdLevel },
      });
    }
    case "gzip": {
      const gzipLevel = level ?? GZIP_DEFAULT_LEVEL;
      if (!Number.isInteger(gzipLevel) || gzipLevel < 0 || gzipLevel > 9) {
        throw new PackFormatError(
          "ERR_PACK_INPUT",
          `invalid gzip level ${level}: expected an integer in 0..9`,
        );
      }
      return gzipSync(raw, { level: gzipLevel });
    }
    default: {
      const unexpected: never = codec;
      throw new PackFormatError("ERR_PACK_HEADER", `unknown codec ${String(unexpected)}`);
    }
  }
}

/**
 * Decompress one column buffer and verify its declared raw length.
 *
 * `context` names the location (`symbol=..., column=...`) so a corrupt payload
 * in a 20 MB pack produces an actionable message instead of "incorrect header
 * check"-style noise.
 */
export function decompressColumn(
  codec: PackCodec,
  stored: Buffer,
  rawLength: number,
  context: string,
): Buffer {
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength % 4 !== 0) {
    throw new PackFormatError(
      "ERR_PACK_CORRUPT",
      `${context}: declared raw length ${rawLength} is not a non-negative multiple of 4`,
    );
  }

  let raw: Buffer;
  switch (codec) {
    case "none": {
      if (stored.length !== rawLength) {
        throw new PackFormatError(
          "ERR_PACK_CORRUPT",
          `${context}: uncompressed column is ${stored.length} B, header declares ${rawLength} B`,
        );
      }
      raw = stored;
      break;
    }
    case "zstd": {
      try {
        raw = zstdDecompressSync(stored);
      } catch (cause) {
        throw new PackFormatError(
          "ERR_PACK_DECOMPRESS",
          `${context}: zstd decompress failed (${stored.length} B stored, ${rawLength} B expected): ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          { cause },
        );
      }
      break;
    }
    case "gzip": {
      try {
        raw = gunzipSync(stored);
      } catch (cause) {
        throw new PackFormatError(
          "ERR_PACK_DECOMPRESS",
          `${context}: gzip decompress failed (${stored.length} B stored, ${rawLength} B expected): ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          { cause },
        );
      }
      break;
    }
    default: {
      const unexpected: never = codec;
      throw new PackFormatError("ERR_PACK_CORRUPT", `unknown column codec ${String(unexpected)}`);
    }
  }

  if (raw.length !== rawLength) {
    throw new PackFormatError(
      "ERR_PACK_CORRUPT",
      `${context}: ${codec} produced ${raw.length} B, header declares ${rawLength} B`,
    );
  }
  return raw;
}
