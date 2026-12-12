import { z } from "zod";

/**
 * Data-pack distribution contracts (`/api/v1/packs`).
 *
 * The server publishes the output of `pnpm packs:build`: one `.epochpack` binary
 * plus a same-name `.json` sidecar per pack. The sidecar is the contract — it is
 * what the manifest endpoint serves and what the download endpoint uses to set
 * `ETag` (sha256) and `Content-Length`.
 *
 * `sha256` is the content address of the binary: clients must verify it before
 * installing a pack (docs/design/embedded-db.md).
 */

/**
 * A pack id is a file stem, so it must stay inside the packs directory: letters,
 * digits, dot, underscore and dash only. `..` is rejected explicitly even though
 * a forward slash is already impossible, because a bare `.`/`..` would resolve a
 * different directory entry on some filesystems.
 */
export const PackIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9._-]+$/, "packId may only contain letters, digits, '.', '_' and '-'")
  .refine((value) => !value.includes(".."), "packId must not contain '..'")
  .refine((value) => value !== "." && value !== "..", "packId is not a valid file name");

export const PackIdParamsSchema = z.object({ packId: PackIdSchema });

/** `?download=1` streams the binary instead of the metadata. */
export const PackQuerySchema = z.object({
  download: z.enum(["0", "1"]).optional(),
});

export const PackSymbolListSchema = z.array(z.string().min(1));

/**
 * One entry of `GET /api/v1/packs`, identical to the `.json` sidecar on disk.
 *
 * `format` names the container: `epochpack/1` is the v1 symbol-chunked layout
 * (`--symbol` / `--universe`), `epochpack-daily/1` is the v2 day-major daily
 * snapshot (`--kind daily`). `kind` is the publisher's intent: `symbol`,
 * `market` or `daily`. A daily entry is still an `interval: "1d"` pack — the
 * format, not the interval, tells clients which decoder to use (the file magic
 * `EPOCHP` / `EPOCHD` is authoritative on the bytes).
 */
export const PackManifestEntrySchema = z.object({
  packId: z.string(),
  format: z.enum(["epochpack/1", "epochpack-daily/1"]),
  formatVersion: z.number().int().positive(),
  kind: z.enum(["symbol", "market", "daily"]),
  /** Binary file name inside the packs directory (`<packId>.epochpack`). */
  file: z.string(),
  interval: z.enum(["1d"]),
  market: z.string(),
  currency: z.string(),
  /** Symbols in pack order; a bar's `symbolId` indexes this array. */
  symbols: PackSymbolListSchema,
  symbolCount: z.number().int().nonnegative(),
  /** Requested window, inclusive, `YYYY-MM-DD`. */
  from: z.iso.date(),
  to: z.iso.date(),
  /** Earliest/latest bar actually present in the pack. */
  firstBar: z.iso.date().nullable(),
  lastBar: z.iso.date().nullable(),
  /** Point-in-time marker: the pack is complete through this instant. */
  asOf: z.iso.datetime({ offset: true }),
  rowCount: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  codec: z.enum(["none", "zstd", "gzip"]),
  level: z.number().int().nonnegative(),
  priceScale: z.number().int().positive(),
  producer: z.string(),
  generatedAt: z.iso.datetime({ offset: true }),
});
export type PackManifestEntry = z.infer<typeof PackManifestEntrySchema>;

export const PackListResponseSchema = z.object({
  packs: z.array(PackManifestEntrySchema),
  total: z.number().int().nonnegative(),
  /** When the listing was produced (the packs themselves carry their own asOf). */
  asOf: z.iso.datetime({ offset: true }),
});
export type PackListResponse = z.infer<typeof PackListResponseSchema>;
