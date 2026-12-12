/**
 * Errors raised by the edge database layer.
 *
 * Pack *format* failures keep using `PackFormatError` from `@epoch/core/data-packs`
 * so a downloader can tell "retry the transfer" from "the pack is wrong"; this
 * class only covers failures introduced by the local install/prune workflow.
 * Every code is stable and machine-readable — the desktop shell maps codes to
 * user-facing messages instead of matching on strings.
 */

export type LocalDbErrorCode =
  /** Caller passed an invalid option (negative budget, unknown interval, ...). */
  | "ERR_LOCAL_INPUT"
  /** The pack file could not be read from disk. */
  | "ERR_LOCAL_IO"
  /**
   * The pack bytes do not hash to the expected SHA-256. Either the download is
   * corrupt or the manifest is stale; nothing was written to the database.
   */
  | "ERR_PACK_SHA_MISMATCH"
  /** A pack cannot be installed without a trusted hash to verify it against. */
  | "ERR_PACK_UNVERIFIED"
  /** The `.json` sidecar is malformed or disagrees with the pack it accompanies. */
  | "ERR_PACK_SIDECAR"
  /** The database schema is missing/older than this build understands. */
  | "ERR_LOCAL_SCHEMA";

/** Failure of a local-db operation; `code` is the contract, `message` is for humans. */
export class LocalDbError extends Error {
  readonly code: LocalDbErrorCode;

  constructor(code: LocalDbErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LocalDbError";
    this.code = code;
  }
}
