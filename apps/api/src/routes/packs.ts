import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createRoute } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Logger } from "pino";
import { z } from "zod";
import type { AppBindings } from "../context";
import {
  PackIdParamsSchema,
  PackListResponseSchema,
  type PackManifestEntry,
  PackManifestEntrySchema,
  PackQuerySchema,
} from "../contracts";
import { HttpError } from "../lib/errors";
import { clientKey, RateLimiter, type RateWindow } from "../lib/rate-limit";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Data-pack distribution.
 *
 * `pnpm packs:build` writes `<packId>.epochpack` + `<packId>.json` into a
 * directory (`PACKS_DIR`, default `<repo>/data/packs`). These routes expose that
 * directory as a tiny read-only file server with a typed manifest:
 *
 * - `GET /api/v1/packs`            → every sidecar, sorted by `packId`; filters
 *                                    `market` / `kind`, `limit` 1–200
 * - `GET /api/v1/packs/{packId}`   → one sidecar
 * - `GET …/{packId}?download=1`    → the binary, `ETag: "<sha256>"`, 304 aware
 *
 * Abuse control: the same in-process fixed-window limiter as
 * `/research/validate` protects bandwidth (downloads) and directory scans
 * (manifest/metadata), and every download attempt is audited with one structured
 * log line (never the full query string).
 *
 * Security: `packId` is validated by `PackIdSchema` before it touches the
 * filesystem (no `/`, no `..`), so path traversal cannot leave the packs dir.
 */

const LIST_CACHE = "public, max-age=30, must-revalidate";
const METADATA_CACHE = "public, max-age=60, must-revalidate";
const PACK_CACHE = "public, max-age=300, must-revalidate";

/** Rate-limit windows per client key (resolved by `clientKey`). */
export interface PackRateLimitPolicy {
  readonly download: readonly RateWindow[];
  readonly metadata: readonly RateWindow[];
}

/** Production policy: downloads 60/min + 600/h, manifest/metadata 120/min. */
export const PACK_RATE_LIMITS: PackRateLimitPolicy = {
  download: [
    { limit: 60, windowMs: 60_000 },
    { limit: 600, windowMs: 3_600_000 },
  ],
  metadata: [{ limit: 120, windowMs: 60_000 }],
};

interface PackRateLimiters {
  download: RateLimiter;
  metadata: RateLimiter;
}

function createPackRateLimiters(policy: PackRateLimitPolicy): PackRateLimiters {
  return {
    download: new RateLimiter(policy.download),
    metadata: new RateLimiter(policy.metadata),
  };
}

/**
 * Process-wide counters, deliberately in-process (same trade-off as
 * `/research/validate`): a multi-replica deployment still needs edge limiting.
 */
let rateLimiters = createPackRateLimiters(PACK_RATE_LIMITS);

/**
 * Replaces the limiter counters. Production keeps `PACK_RATE_LIMITS`; tests pass
 * tiny windows so a 429 is one request away, then restore the defaults.
 */
export function configurePackRateLimits(policy: PackRateLimitPolicy = PACK_RATE_LIMITS): void {
  rateLimiters = createPackRateLimiters(policy);
}

/**
 * `GET /api/v1/packs` filters.
 *
 * `kind` is intentionally a free string: unknown values (e.g. a future `intraday`
 * kind) are ignored instead of rejected, so adding a pack kind later does not
 * break old clients. `market` matching is case-insensitive. `limit` outside
 * 1–200 stays a validation error.
 */
const PackListQuerySchema = z.object({
  market: z.string().trim().min(1).max(32).optional(),
  kind: z.string().trim().max(32).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const DEFAULT_LIST_LIMIT = 100;

/** Only the documented sidecar kinds act as a filter; anything else is a no-op. */
function kindFilterOf(kind: string | undefined): PackManifestEntry["kind"] | undefined {
  const normalized = kind?.toLowerCase();
  return normalized === "symbol" || normalized === "market" || normalized === "daily"
    ? normalized
    : undefined;
}

/** Root marker; relative `PACKS_DIR` resolves against it, like `DATABASE_URL`. */
const WORKSPACE_MARKER = "pnpm-workspace.yaml";

function findRepositoryRoot(start: string): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(resolve(directory, WORKSPACE_MARKER))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(start);
    directory = parent;
  }
}

/**
 * Resolved per request (not at module load) so tests and deployments can point
 * the route at a temporary/extra directory without rebuilding the app.
 */
function packsDirectory(): string {
  const configured = process.env.PACKS_DIR?.trim();
  if (!configured) return resolve(findRepositoryRoot(process.cwd()), "data", "packs");
  return isAbsolute(configured)
    ? configured
    : resolve(findRepositoryRoot(process.cwd()), configured);
}

/** Parses one sidecar; `null` when missing, unreadable or not a pack manifest. */
async function readPackMetadata(
  directory: string,
  packId: string,
): Promise<PackManifestEntry | null> {
  let raw: string;
  try {
    raw = await readFile(join(directory, `${packId}.json`), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = PackManifestEntrySchema.safeParse(JSON.parse(raw));
    // The file name is the identity; a sidecar claiming another packId is stale.
    if (!parsed.success || parsed.data.packId !== packId) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/** Sorted manifests; a missing directory is an empty catalogue, not an error. */
async function scanPacks(directory: string): Promise<PackManifestEntry[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }

  const packs: PackManifestEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const packId = name.slice(0, -".json".length);
    const metadata = await readPackMetadata(directory, packId);
    if (metadata) packs.push(metadata);
  }

  return packs.sort((left, right) =>
    left.packId < right.packId ? -1 : left.packId > right.packId ? 1 : 0,
  );
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "ENOENT";
}

/** `If-None-Match` may hold a comma-separated list, weak tags and `*`. */
function etagMatches(header: string | undefined, sha256: string): boolean {
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const tag = candidate.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");
    return tag === "*" || tag.toLowerCase() === sha256.toLowerCase();
  });
}

/** Newest `generatedAt` in the returned set; the listing instant when empty. */
function latestGeneratedAt(packs: readonly PackManifestEntry[]): string {
  let latest = Number.NEGATIVE_INFINITY;
  for (const pack of packs) {
    const generated = Date.parse(pack.generatedAt);
    if (Number.isFinite(generated) && generated > latest) latest = generated;
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : new Date().toISOString();
}

/** One structured line per download attempt; never the full query string. */
function auditDownload(
  logger: Logger,
  audit: { packId: string; bytes: number; status: number; ip: string },
): void {
  logger.info(audit, "pack download");
}

/** 429 shape shared with `/research/validate`; `Retry-After` is whole seconds. */
function rateLimited(c: Context<AppBindings>, retryAfterMs: number) {
  c.header("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  return c.json(
    {
      error: {
        code: "RATE_LIMITED",
        message: "Too many pack requests. Try again shortly.",
      },
    },
    429,
  );
}

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/packs",
  tags: ["packs"],
  summary: "List downloadable data packs",
  description:
    "Scans the packs directory for `<packId>.json` sidecars and returns them sorted by packId. Supports `market` / `kind` filters and `limit` (1–200, default 100); `total` counts matches before the limit. A missing directory yields an empty list.",
  operationId: "listPacks",
  request: { query: PackListQuerySchema },
  responses: {
    200: jsonContent(PackListResponseSchema, "Available packs"),
    400: errorContent("Invalid query parameters"),
    429: errorContent("Too many requests"),
  },
});

const detailRoute = createRoute({
  method: "get",
  path: "/api/v1/packs/{packId}",
  tags: ["packs"],
  summary: "Pack metadata, or the .epochpack binary with ?download=1",
  description:
    "Without `download`, returns the manifest sidecar. With `download=1`, streams the binary as application/octet-stream, sets `ETag` to the pack sha256 and honours `If-None-Match` with 304.",
  operationId: "getPack",
  request: { params: PackIdParamsSchema, query: PackQuerySchema },
  responses: {
    200: {
      description: "Pack metadata (JSON) or pack bytes (application/octet-stream)",
      content: {
        "application/json": { schema: PackManifestEntrySchema },
        "application/octet-stream": { schema: { type: "string", format: "binary" } },
      },
    },
    304: { description: "Pack unchanged; matching If-None-Match" },
    400: errorContent("Invalid packId"),
    404: errorContent("Pack not found"),
    429: errorContent("Too many requests"),
  },
});

export function registerPackRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // Cheap manifest reads and bandwidth-heavy downloads get separate windows.
  // Registered before the handlers so invalid ids cannot probe the filesystem
  // for free; non-GET traffic (CORS preflight) is not counted.
  app.use("/api/v1/packs", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const decision = rateLimiters.metadata.check(clientKey(c.req.raw.headers));
    if (!decision.allowed) return rateLimited(c, decision.retryAfterMs);
    await next();
  });
  app.use("/api/v1/packs/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const url = new URL(c.req.url);
    // Hono's `/x/*` pattern also matches `/x`: the list route already counted
    // above, so skip it here instead of charging a manifest read twice.
    if (url.pathname === "/api/v1/packs") return next();
    const isDownload = url.searchParams.get("download") === "1";
    const limiter = isDownload ? rateLimiters.download : rateLimiters.metadata;
    const decision = limiter.check(clientKey(c.req.raw.headers));
    if (!decision.allowed) return rateLimited(c, decision.retryAfterMs);
    await next();
  });

  return app
    .openapi(listRoute, async (c) => {
      const { market, kind, limit } = c.req.valid("query");
      const wantedMarket = market?.toLowerCase();
      const wantedKind = kindFilterOf(kind);
      const packs = (await scanPacks(packsDirectory())).filter((pack) => {
        if (wantedMarket && pack.market.toLowerCase() !== wantedMarket) return false;
        if (wantedKind && pack.kind !== wantedKind) return false;
        return true;
      });
      const page = packs.slice(0, limit ?? DEFAULT_LIST_LIMIT);
      c.header("cache-control", LIST_CACHE);
      return c.json({ packs: page, total: packs.length, asOf: latestGeneratedAt(packs) }, 200);
    })
    .openapi(detailRoute, async (c) => {
      const { packId } = c.req.valid("param");
      const { download } = c.req.valid("query");
      const directory = packsDirectory();
      const ip = clientKey(c.req.raw.headers);
      const logger = c.get("logger");

      const metadata = await readPackMetadata(directory, packId);
      if (!metadata) {
        if (download === "1") auditDownload(logger, { packId, bytes: 0, status: 404, ip });
        throw new HttpError(404, "NOT_FOUND", `Data pack "${packId}" not found`);
      }
      const etag = `"${metadata.sha256}"`;

      if (download !== "1") {
        c.header("cache-control", METADATA_CACHE);
        c.header("etag", etag);
        c.header("x-pack-sha256", metadata.sha256);
        return c.json(metadata, 200);
      }

      if (etagMatches(c.req.header("if-none-match"), metadata.sha256)) {
        // Revalidate before touching the binary: a matching ETag means no file read.
        auditDownload(logger, { packId, bytes: 0, status: 304, ip });
        c.header("cache-control", PACK_CACHE);
        c.header("etag", etag);
        c.header("x-pack-sha256", metadata.sha256);
        return c.body(null, 304);
      }

      let body: Buffer;
      try {
        body = await readFile(join(directory, `${packId}.epochpack`));
      } catch (error) {
        if (isNotFound(error)) {
          auditDownload(logger, { packId, bytes: 0, status: 404, ip });
          throw new HttpError(
            404,
            "NOT_FOUND",
            `Data pack "${packId}" has metadata but no .epochpack file`,
          );
        }
        throw error;
      }

      auditDownload(logger, { packId, bytes: body.byteLength, status: 200, ip });
      return c.body(new Uint8Array(body), 200, {
        "cache-control": PACK_CACHE,
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        "content-disposition": `attachment; filename="${packId}.epochpack"`,
        etag,
        "x-pack-sha256": metadata.sha256,
      });
    });
}
