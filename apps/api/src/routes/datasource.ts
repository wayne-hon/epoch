import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  applyTierOverrides,
  applyTierPins,
  catalogStats,
  type DatasourceClient,
  DatasourceError,
  describeEndpoint,
  type EndpointDefinition,
  endpointParamsJsonSchema,
  getCatalogEntry,
  isSupplemental,
  loadTierPins,
  type ProbeResult,
  probeAll,
  resolveTierPolicy,
  searchCatalog,
  summariseProbes,
  tierOverridesFromSummary,
} from "@epoch/datasource";
import { createRoute } from "@hono/zod-openapi";
import type { Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../context";
import {
  DatasourceInterfaceDetailSchema,
  DatasourceInterfaceIdParamsSchema,
  DatasourceInterfaceListQuerySchema,
  DatasourceInterfaceListResponseSchema,
  DatasourceProbeRunRequestSchema,
  DatasourceProbeRunResponseSchema,
  DatasourceProbeSchema,
  DatasourceProbeSummaryRowSchema,
  DatasourceProbesResponseSchema,
  DatasourceProbeTotalsSchema,
  DatasourceRunResponseSchema,
} from "../contracts";
import { marketData, marketGovernor } from "../datasource/client";
import { createAlerter } from "../lib/alerts";
import { HttpError } from "../lib/errors";
import { clientKey, RateLimiter, type RateWindow } from "../lib/rate-limit";
import { enforceRole } from "../middleware/roles";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Datasource interface catalog + execution API (`/api/v1/datasource`).
 *
 * Four read-only routes over the `@epoch/datasource` registry:
 *
 * - `GET /interfaces`          → search/list registered interfaces (metadata only)
 * - `GET /interfaces/{id}`     → definition + params JSON Schema + recent probes
 * - `GET /interfaces/{id}/run` → execute a certified/probation interface (cache + rate limit)
 * - `GET /probes`              → summary of the committed live probe report
 *
 * Plus one operation route:
 *
 * - `POST /probes/run`         → admin-triggered live sweep that applies tiers in-process
 *
 * The registry is the whitelist: `/run` cannot be pointed at an arbitrary URL or
 * function. `blocked` interfaces are refused with 403 instead of returning empty
 * data, because a silent empty result is indistinguishable from "market closed".
 * Transport failures map to 502/429 with the upstream status preserved.
 *
 * The probe report is read from disk per request (`DATASOURCE_PROBE_REPORT` or
 * `docs/data/probe-report.json`) so re-running the CLI updates the API
 * without a restart — the same trade-off as the data-pack manifest route.
 *
 * `/probes/run` is deliberately not on the global auth stack: it is an
 * operations endpoint for a cron job, gated by `DATASOURCE_ADMIN_TOKEN` (a
 * Bearer token) and absent (404) unless that variable is configured. One sweep
 * at a time per process (409 otherwise) and two triggers per IP per minute,
 * because each run spends minutes on public upstreams.
 */

const LIST_CACHE = "public, max-age=30, must-revalidate";
const REPORT_REPO_MARKER = "pnpm-workspace.yaml";

/** Rate-limit windows per client key (resolved by `clientKey`). */
export interface DatasourceRateLimitPolicy {
  /** `/interfaces/{id}/run`: one upstream call per hit, so tighter. */
  readonly run: readonly RateWindow[];
  /** Catalog/detail/probe reads: cheap in-process lookups. */
  readonly catalog: readonly RateWindow[];
  /** Admin probe trigger: two per minute, because a sweep is minutes of work. */
  readonly probe?: readonly RateWindow[];
}

/** Production policy for the admin probe trigger. */
export const DATASOURCE_PROBE_RATE_LIMIT: readonly RateWindow[] = [{ limit: 2, windowMs: 60_000 }];

/** Production policy: runs 30/min + 300/h; catalog reads 120/min. */
export const DATASOURCE_RATE_LIMITS: DatasourceRateLimitPolicy = {
  run: [
    { limit: 30, windowMs: 60_000 },
    { limit: 300, windowMs: 3_600_000 },
  ],
  catalog: [{ limit: 120, windowMs: 60_000 }],
  probe: DATASOURCE_PROBE_RATE_LIMIT,
};

interface DatasourceRateLimiters {
  run: RateLimiter;
  catalog: RateLimiter;
  probe: RateLimiter;
}

function createLimiters(policy: DatasourceRateLimitPolicy): DatasourceRateLimiters {
  return {
    run: new RateLimiter(policy.run),
    catalog: new RateLimiter(policy.catalog),
    probe: new RateLimiter(policy.probe ?? DATASOURCE_PROBE_RATE_LIMIT),
  };
}

let rateLimiters = createLimiters(DATASOURCE_RATE_LIMITS);

let client: DatasourceClient = marketData;
let configuredReportPath: string | null = null;

/** How many samples each interface gets in one admin-triggered sweep. */
export interface DatasourceProbeRunOptions {
  /** Samples per interface, already validated to 1–3 by the request schema. */
  readonly samples: number;
}

/**
 * Probe runner seam.
 *
 * Production runs the framework's `probeAll` once per sample round (sequential,
 * with the default push2 cooldown); tests inject a deterministic runner so the
 * route never touches the network. Kept as injectable state instead of a route
 * parameter because `registerDatasourceRoutes` is called without options by
 * `routes/index.ts` and the same process-wide client is swapped in tests.
 */
export type DatasourceProbeRunner = (
  definitions: readonly EndpointDefinition[],
  options: DatasourceProbeRunOptions,
) => Promise<ProbeResult[]>;

/**
 * Default runner: one `probeAll` sweep per sample round.
 *
 * `probeAll` is the only safe primitive here — sequential requests with the
 * per-class cooldown (1200ms for eastmoney push2) — so multiple samples are
 * modelled as multiple sweeps rather than a fan-out.
 */
async function defaultProbeRunner(
  definitions: readonly EndpointDefinition[],
  { samples }: DatasourceProbeRunOptions,
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (let round = 0; round < samples; round += 1) {
    results.push(...(await probeAll(definitions, { governor: marketGovernor })));
  }
  return results;
}

let probeRunner: DatasourceProbeRunner = defaultProbeRunner;

/** Process-wide guard: a sweep is expensive and hostile to upstreams. */
let probeInFlight = false;

/**
 * Test/deployment override. Production uses the defaults (built-in registry +
 * committed report); tests inject a client with a fixture transport and a
 * temporary report path, then restore by calling this with no arguments.
 */
export function configureDatasource(
  options: {
    client?: DatasourceClient;
    probeReportPath?: string | null;
    probeRunner?: DatasourceProbeRunner | null;
  } = {},
): void {
  client = options.client ?? marketData;
  configuredReportPath = options.probeReportPath ?? null;
  probeRunner = options.probeRunner ?? defaultProbeRunner;
  probeInFlight = false;
  rateLimiters = createLimiters(DATASOURCE_RATE_LIMITS);
}

/** Replace the limiter counters (tests use tiny windows; production keeps defaults). */
export function configureDatasourceRateLimits(
  policy: DatasourceRateLimitPolicy = DATASOURCE_RATE_LIMITS,
): void {
  rateLimiters = createLimiters(policy);
}

/** Root marker; relative `DATASOURCE_PROBE_REPORT` resolves against it. */
function findRepositoryRoot(start: string): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(join(directory, REPORT_REPO_MARKER))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(start);
    directory = parent;
  }
}

function probeReportFile(): string {
  if (configuredReportPath) return configuredReportPath;
  const configured = process.env.DATASOURCE_PROBE_REPORT?.trim();
  if (!configured) {
    return resolve(findRepositoryRoot(process.cwd()), "docs", "data", "probe-report.json");
  }
  return isAbsolute(configured)
    ? configured
    : resolve(findRepositoryRoot(process.cwd()), configured);
}

/**
 * Manual pin file used by the admin probe trigger.
 *
 * Relative values resolve against the repository root, exactly like
 * `DATASOURCE_PROBE_REPORT`; a missing file means "no pins" (`loadTierPins`
 * tolerates it), which is why this needs no existence check before loading.
 */
function tierPinsFile(): string {
  const configured = process.env.DATASOURCE_TIER_PINS?.trim();
  if (!configured) return resolve(findRepositoryRoot(process.cwd()), "config", "tier-pins.json");
  return isAbsolute(configured)
    ? configured
    : resolve(findRepositoryRoot(process.cwd()), configured);
}

/**
 * The admin token, or `undefined` when the probe trigger is disabled.
 *
 * Read per request (not cached at import) so `DATASOURCE_ADMIN_TOKEN` is part of
 * the environment contract, not of the module's load order — and so tests can
 * flip it without a fresh process.
 */
function configuredAdminToken(): string | undefined {
  const token = process.env.DATASOURCE_ADMIN_TOKEN?.trim();
  return token && token.length > 0 ? token : undefined;
}

/**
 * Constant-time Bearer comparison.
 *
 * A wrong token and a missing token both yield `false`; the length check is
 * compared against the expected buffer so the fast path does not leak the
 * token length either.
 */
function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header) return false;
  const provided = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim();
  if (!provided) return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (providedBytes.length !== expectedBytes.length) {
    void timingSafeEqual(expectedBytes, expectedBytes);
    return false;
  }
  return timingSafeEqual(providedBytes, expectedBytes);
}

/** Every registered definition, in registration order (the sweep's whitelist). */
function registeredDefinitions(): EndpointDefinition[] {
  const definitions: EndpointDefinition[] = [];
  for (const id of client.registry.ids()) {
    const definition = client.registry.get(id);
    if (definition && !isSupplemental(id)) definitions.push(definition);
  }
  return definitions;
}

/** Internal shape of `docs/data/probe-report.json`; tolerant on purpose. */
const ProbeReportFileSchema = z.object({
  generatedAt: z.string().optional(),
  note: z.string().optional(),
  probes: z.array(DatasourceProbeSchema).default([]),
  summary: z
    .object({
      rows: z.array(DatasourceProbeSummaryRowSchema.omit({ title: true, tier: true })).default([]),
      totals: DatasourceProbeTotalsSchema.optional(),
    })
    .optional(),
});

type ProbeReportFile = z.infer<typeof ProbeReportFileSchema>;

const EMPTY_REPORT: ProbeReportFile = { probes: [], summary: { rows: [] } };

/**
 * Read + validate the committed probe report. A missing or unreadable report is
 * an empty catalog view, not an error: the API must still serve the registry.
 */
async function readProbeReport(): Promise<ProbeReportFile> {
  let raw: string;
  try {
    raw = await readFile(probeReportFile(), "utf8");
  } catch {
    return EMPTY_REPORT;
  }
  try {
    const parsed = ProbeReportFileSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : EMPTY_REPORT;
  } catch {
    return EMPTY_REPORT;
  }
}

/** Datasource error → HTTP error. Never carries transport or URL details. */
function datasourceHttpError(error: DatasourceError): HttpError {
  switch (error.code) {
    case "unknown_endpoint":
      return new HttpError(404, "ENDPOINT_NOT_FOUND", error.message);
    case "blocked_endpoint":
      return new HttpError(403, "ENDPOINT_BLOCKED", error.message);
    case "invalid_params":
      return new HttpError(400, "INVALID_PARAMS", error.message, {
        issues: error.issues ?? [],
      });
    case "invalid_request":
      return new HttpError(400, "INVALID_REQUEST", error.message);
    case "http_error": {
      // The upstream status is preserved only when it is a client-facing 429;
      // every other vendor failure is an upstream problem, not ours.
      const status = error.httpStatus === 429 ? 429 : 502;
      return new HttpError(
        status,
        status === 429 ? "RATE_LIMITED" : "UPSTREAM_ERROR",
        error.message,
      );
    }
    case "timeout":
    case "aborted":
    case "network_error":
    case "decode_error":
    case "schema_error":
    case "no_transport":
      return new HttpError(502, "UPSTREAM_UNAVAILABLE", error.message);
    default:
      return new HttpError(502, "UPSTREAM_UNAVAILABLE", error.message);
  }
}

/** Run a datasource operation, translating classified failures into HTTP errors. */
async function withinDatasource<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof DatasourceError) throw datasourceHttpError(error);
    throw error;
  }
}

function rateLimited(c: Context<AppBindings>, retryAfterMs: number) {
  c.header("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  return c.json(
    {
      error: {
        code: "RATE_LIMITED",
        message: "Too many datasource requests. Try again shortly.",
      },
    },
    429,
  );
}

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/interfaces",
  tags: ["datasource"],
  summary: "Search the registered datasource interfaces",
  description:
    "Lists whitelisted upstream interfaces with their tier (certified / probation / blocked), provider, category and cache policy. `q` is a whitespace-separated fuzzy match over id/title/taxonomy/notes; `total` counts matches before `limit` (1-200, default 100). Only registered interfaces are listed.",
  operationId: "listDatasourceInterfaces",
  request: { query: DatasourceInterfaceListQuerySchema },
  responses: {
    200: jsonContent(DatasourceInterfaceListResponseSchema, "Registered interfaces"),
    400: errorContent("Invalid query parameters"),
    429: errorContent("Too many requests"),
  },
});

const detailRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/interfaces/{id}",
  tags: ["datasource"],
  summary: "One interface definition with its recent probe samples",
  description:
    "Returns the interface metadata, the JSON Schema of its accepted params, the known-good sample params, and up to five of its most recent probe samples (newest first). Blocked interfaces are still described here so clients can explain why they are unavailable.",
  operationId: "getDatasourceInterface",
  request: { params: DatasourceInterfaceIdParamsSchema },
  responses: {
    200: jsonContent(DatasourceInterfaceDetailSchema, "Interface definition"),
    400: errorContent("Invalid interface id"),
    404: errorContent("Unknown interface"),
    429: errorContent("Too many requests"),
  },
});

/**
 * `/run` takes interface-specific params as ordinary query parameters (e.g.
 * `?symbol=600519.SH&limit=5`), so it has no fixed query schema. `cache=0`
 * forces a live read; every other key is validated by the interface itself.
 */
const runRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/interfaces/{id}/run",
  tags: ["datasource"],
  summary: "Execute a certified or probation interface",
  description:
    "Runs one whitelisted interface through the datasource client: params are validated by the interface's zod schema (400 on failure), results are TTL-cached with in-flight coalescing (`cache=0` forces a live read), and `probation` results carry a notice. When the interface declares `fallbacks` and the primary fails with a degradable error (network/timeout/HTTP/schema/decode/blocked), the alternatives are tried in order; a payload served that way returns `degraded: true` with its `usedId` and per-attempt `attempts`. The cache key stays the requested id. Blocked interfaces without alternatives return 403; upstream failures return 502, or 429 when the vendor reported rate limiting.",
  operationId: "runDatasourceInterface",
  request: { params: DatasourceInterfaceIdParamsSchema },
  responses: {
    200: jsonContent(DatasourceRunResponseSchema, "Normalised interface payload"),
    400: errorContent("Invalid params"),
    401: errorContent("Sign in required for manual data products"),
    403: errorContent("Interface is blocked"),
    404: errorContent("Unknown interface"),
    429: errorContent("Too many requests"),
    502: errorContent("Upstream unavailable"),
  },
});

const probesRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/probes",
  tags: ["datasource"],
  summary: "Latest live probe report summary",
  description:
    "Summarises the committed probe sweep (`docs/data/probe-report.json`): per-interface sample counts, success rate, p50/p95 latency, last status and the tier the probe data recommends. Returns nulls and empty aggregates when no report has been committed yet.",
  operationId: "getDatasourceProbes",
  responses: {
    200: jsonContent(DatasourceProbesResponseSchema, "Probe report summary"),
    429: errorContent("Too many requests"),
  },
});

const CatalogEntrySchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string(),
  sourceUrl: z.string(),
  module: z.string(),
  params: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      type: z.string().nullable(),
    }),
  ),
});

const catalogListRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/catalog",
  tags: ["datasource"],
  summary: "Search the imported interface catalog (metadata only, not executable)",
  operationId: "searchDatasourceCatalog",
  request: {
    query: z.object({
      q: z.string().trim().max(64).optional(),
      category: z.string().trim().max(32).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }),
  },
  responses: {
    200: jsonContent(
      z.object({
        source: z.string(),
        stats: z.object({
          total: z.number(),
          byCategory: z.record(z.string(), z.number()),
          version: z.string(),
          generatedAt: z.string(),
        }),
        entries: z.array(CatalogEntrySchema),
      }),
      "Catalog entries",
    ),
  },
});

const catalogDetailRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/catalog/{id}",
  tags: ["datasource"],
  summary: "Describe one imported catalog interface (metadata only)",
  operationId: "getDatasourceCatalogEntry",
  request: { params: z.object({ id: z.string().trim().min(1).max(120) }) },
  responses: {
    200: jsonContent(z.object({ entry: CatalogEntrySchema }), "Catalog entry"),
    404: errorContent("Not found"),
  },
});

/**
 * Admin-triggered live sweep. Deliberately not part of the public catalog
 * surface: no global auth (it is a cron endpoint), a dedicated Bearer token, and
 * a 404 when that token is not configured so a deployment cannot accidentally
 * expose it.
 */
const probeRunRoute = createRoute({
  method: "post",
  path: "/api/v1/datasource/probes/run",
  tags: ["datasource"],
  summary: "Run a live probe sweep and apply tier decisions",
  description:
    "Operations endpoint (not for browsers). Runs `probeAll` over routine interfaces (manual BY products excluded) — one sample each by default, `samples` 1-3 allowed — then applies the manual pins file and the probe report's tier recommendations to the process-wide registry. Manual pins are applied first and protect their ids from the report (`skipped: pinned`); the report's recommendations follow the resolved `DATASOURCE_TIER_POLICY` (`downgrade-only` by default). Requires `Authorization: Bearer <DATASOURCE_ADMIN_TOKEN>`; the route returns 404 when that environment variable is unset. One sweep at a time per process (409), two triggers per IP per minute (429). The response carries samples, summary and tier decisions but never upstream URLs, request headers or the admin token.",
  operationId: "runDatasourceProbes",
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: DatasourceProbeRunRequestSchema } },
    },
  },
  responses: {
    200: jsonContent(DatasourceProbeRunResponseSchema, "Probe sweep finished"),
    400: errorContent("Invalid request body"),
    401: errorContent("Missing or invalid admin token"),
    404: errorContent("Probe trigger is disabled on this instance"),
    409: errorContent("A probe sweep is already running"),
    429: errorContent("Too many probe triggers"),
  },
});

export function registerDatasourceRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // One limiter covers the whole catalog; `/run` gets the tighter window because
  // it can reach an upstream (and upstream bans are the expensive failure mode).
  app.use("/api/v1/datasource/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const path = new URL(c.req.url).pathname;
    const limiter = path.endsWith("/run") ? rateLimiters.run : rateLimiters.catalog;
    const decision = limiter.check(clientKey(c.req.raw.headers));
    if (!decision.allowed) return rateLimited(c, decision.retryAfterMs);
    await next();
  });

  return app
    .openapi(listRoute, async (c) => {
      const { q, category, provider, tier, limit } = c.req.valid("query");
      const matches = client.list({ q, category, provider, tier });
      const page = matches.slice(0, limit ?? 100);
      c.header("cache-control", LIST_CACHE);
      return c.json(
        { interfaces: page, total: matches.length, asOf: new Date().toISOString() },
        200,
      );
    })
    .openapi(detailRoute, async (c) => {
      const { id } = c.req.valid("param");
      // `require` gives the typo-suggestion message; the registry is the whitelist.
      const definition = await withinDatasource(async () => client.registry.require(id));
      const report = await readProbeReport();
      const samples = report.probes
        .filter((probe) => probe.id === id)
        .sort((left, right) => right.checkedAt.localeCompare(left.checkedAt));

      return c.json(
        {
          interface: {
            ...describeEndpoint(definition),
            paramsSchema: endpointParamsJsonSchema(definition),
            sampleParams: definition.sampleParams,
          },
          lastProbe: samples[0] ?? null,
          probes: samples.slice(0, 5),
        },
        200,
      );
    })
    .openapi(runRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (isSupplemental(id))
        await enforceRole(c, "researcher", { action: "datasource.supplemental.run" });
      const query = c.req.query();
      const params: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(query)) {
        if (key === "cache") continue;
        params[key] = value;
      }
      const useCache = query.cache !== "0";
      const run = await withinDatasource(() => client.run(id, params, { cache: useCache }));

      c.header("cache-control", "no-store");
      return c.json(
        {
          id: run.id,
          // `usedId`/`degraded`/`attempts` tell a client the payload came from
          // an alternative source, without leaking the upstream URL.
          usedId: run.usedId,
          degraded: run.degraded,
          tier: run.tier,
          probation: run.probation,
          ...(run.notice === undefined ? {} : { notice: run.notice }),
          attempts: run.attempts.map((attempt) => ({ ...attempt })),
          data: run.data,
          cached: run.cached,
          source: run.source,
          latencyMs: run.latencyMs,
          httpStatus: run.httpStatus,
          checkedAt: run.checkedAt,
        },
        200,
      );
    })
    .openapi(probesRoute, async (c) => {
      const report = await readProbeReport();
      const rows = report.summary?.rows ?? [];
      const interfaces = rows.map((row) => {
        const definition = client.get(row.id);
        return {
          ...row,
          title: definition?.title ?? null,
          tier: definition?.tier ?? null,
        };
      });
      const totals =
        report.summary?.totals ??
        ({
          endpoints: interfaces.length,
          samples: interfaces.reduce((sum, row) => sum + row.samples, 0),
          ok: interfaces.reduce((sum, row) => sum + row.ok, 0),
          degraded: interfaces.reduce((sum, row) => sum + row.degraded, 0),
          failed: interfaces.reduce((sum, row) => sum + row.failed, 0),
        } satisfies z.infer<typeof DatasourceProbeTotalsSchema>);

      return c.json(
        {
          generatedAt: report.generatedAt ?? null,
          note: report.note ?? null,
          totals,
          interfaces,
        },
        200,
      );
    })
    .openapi(catalogListRoute, async (c) => {
      const { q, category, limit } = c.req.valid("query");
      return c.json(
        {
          source: "akshare",
          stats: catalogStats(),
          entries: searchCatalog({ q, category, limit }),
        },
        200,
      );
    })
    .openapi(catalogDetailRoute, async (c) => {
      const { id } = c.req.valid("param");
      const entry = getCatalogEntry(id);
      if (!entry) throw new HttpError(404, "NOT_FOUND", `Catalog interface "${id}" not found`);
      return c.json({ entry }, 200);
    })
    .openapi(probeRunRoute, async (c) => {
      // 404 (rather than 401) when disabled: the deployment, not the caller,
      // has to enable this route, so there is nothing for a client to fix.
      const token = configuredAdminToken();
      if (!token) {
        throw new HttpError(
          404,
          "NOT_FOUND",
          "Datasource probe runs are not enabled on this instance.",
        );
      }
      if (!bearerMatches(c.req.header("authorization"), token)) {
        throw new HttpError(401, "UNAUTHORIZED", "A valid datasource admin token is required.");
      }

      // Cheap protection before the expensive path: a sweep can take minutes.
      const decision = rateLimiters.probe.check(clientKey(c.req.raw.headers));
      if (!decision.allowed) return rateLimited(c, decision.retryAfterMs);

      if (probeInFlight) {
        throw new HttpError(
          409,
          "PROBE_IN_PROGRESS",
          "A datasource probe sweep is already running; retry after it finishes.",
        );
      }

      const body = c.req.valid("json");
      const samples = body?.samples ?? 1;
      const definitions = registeredDefinitions();
      const ranAt = new Date().toISOString();
      probeInFlight = true;
      try {
        const results = await probeRunner(definitions, { samples });
        const summary = summariseProbes(results);

        // Operator intent first: pins win, and their ids are then off-limits to
        // the report (`applyTierOverrides` reports them as `skipped: "pinned"`).
        const pins = await loadTierPins(tierPinsFile());
        const pinned = applyTierPins(client.registry, pins);

        const policy = resolveTierPolicy(process.env.DATASOURCE_TIER_POLICY, "downgrade-only");
        const overrides = tierOverridesFromSummary(summary);
        const report = applyTierOverrides(client.registry, overrides, { policy });

        const applied = [
          ...pinned.applied.map((entry) => ({ ...entry, source: "pin" as const })),
          ...report.applied.map((entry) => ({ ...entry, source: "overrides" as const })),
        ];
        const suppressed = [...report.suppressed];
        const skipped = [...pinned.skipped, ...report.skipped];

        c.get("logger").info(
          {
            ranAt,
            samples,
            endpoints: definitions.length,
            samplesProbed: results.length,
            totals: summary.totals,
            policy,
            applied: applied.length,
            suppressed: suppressed.length,
            skipped: skipped.length,
          },
          "datasource probe sweep applied tiers",
        );

        c.header("cache-control", "no-store");

        // A sweep that starts blocking endpoints is an operational event: the
        // registry drops them from fallback chains, which silently degrades
        // coverage. Alert the on-call channel (log-only when unconfigured).
        const failed = results.filter((result) => result.status !== "ok").length;
        if (failed > 0) {
          createAlerter({ log: (line) => c.get("logger").warn(line) }).send({
            event: "datasource.probe_failed",
            severity: summary.totals.failed > 0 ? "critical" : "warning",
            message: `${failed}/${results.length} datasource endpoints failed the sweep`,
            context: {
              ranAt,
              failed,
              failedTotal: summary.totals.failed,
              applied: applied.length,
            },
          });
        }

        return c.json(
          { ranAt, results, summary, tiers: { policy, applied, suppressed, skipped } },
          200,
        );
      } finally {
        probeInFlight = false;
      }
    });
}
