/**
 * Content addressing for `.epochpack` files.
 *
 * A pack is deterministic (see `encodePack`), so its SHA-256 is a content
 * address: the same input bars always produce the same digest, and a manifest
 * can name a pack by digest instead of by URL+mtime. That is what makes the
 * on-demand download story auditable — the client can verify bytes on disk
 * against the manifest without trusting the CDN.
 *
 * The container's CRC32 only protects the header against accidental damage; it
 * is *not* a security or integrity check for the data. Optional zstd frame
 * checksums are not enabled by default either (a flipped bit inside a payload
 * may decompress without raising), so a downloaded pack must be checked against
 * the manifest's SHA-256 before it is put in the cache.
 */

import { createHash } from "node:crypto";

/** Lower-case hex SHA-256 of a pack buffer, e.g. `"3f2a…"`. */
export function packSha256(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/** True when `buffer` hashes to `expected` (case-insensitive hex). */
export function packMatchesSha256(buffer: Uint8Array, expected: string): boolean {
  return packSha256(buffer) === expected.trim().toLowerCase();
}
