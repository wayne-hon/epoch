import {
  DATASOURCE_ERROR_CODES,
  ENDPOINT_CATEGORIES,
  ENDPOINT_PROVIDERS,
  ENDPOINT_TIERS,
  RATE_LIMIT_CLASSES,
  TIER_POLICIES,
} from "@epoch/datasource";
import { z } from "zod";

/**
 * HTTP contracts for the datasource interface catalog (`/api/v1/datasource`).
 *
 * The wire shape is deliberately *not* the internal `EndpointDefinition`: no
 * request builders, no transport details, no vendor URLs beyond the public
 * `sourceUrl` humans need for attribution. Tiers are part of the contract
 * because callers must be able to see that a result is uncertified (`probation`)
 * or unavailable (`blocked`).
 */

export const DatasourceCategorySchema = z.enum(ENDPOINT_CATEGORIES);
export const DatasourceProviderSchema = z.enum(ENDPOINT_PROVIDERS);
export const DatasourceTierSchema = z.enum(ENDPOINT_TIERS);
export const DatasourceRateLimitClassSchema = z.enum(RATE_LIMIT_CLASSES);

/** One catalog entry; mirrors `EndpointSummary` from `@epoch/datasource`. */
export const DatasourceInterfaceSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  category: DatasourceCategorySchema,
  provider: DatasourceProviderSchema,
  /** Public upstream documentation/page URL (never a templated fetch URL). */
  sourceUrl: z.url(),
  tier: DatasourceTierSchema,
  rateLimitClass: DatasourceRateLimitClassSchema,
  cacheTtlSec: z.number().int().nonnegative(),
  authRequired: z.boolean(),
  /**
   * Alternative interfaces to try, in order, when this one fails. Omitted for
   * interfaces without a spare source, so the shape stays backwards compatible.
   */
  fallbacks: z.array(z.string().min(1)).optional(),
  notes: z.string(),
});
export type DatasourceInterfaceSummary = z.infer<typeof DatasourceInterfaceSummarySchema>;

/** JSON Schema of an interface's accepted params, derived from its zod schema. */
export const DatasourceParamsSchemaSchema = z.record(z.string(), z.unknown()).nullable();

export const DatasourceInterfaceIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(
    /^[a-z0-9_.]+$/i,
    "interface id may only contain letters, digits, underscores and dots (e.g. cn.equity.daily)",
  );

export const DatasourceInterfaceIdParamsSchema = z.object({ id: DatasourceInterfaceIdSchema });

/** `GET /api/v1/datasource/interfaces` filters. */
export const DatasourceInterfaceListQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: DatasourceCategorySchema.optional(),
  provider: DatasourceProviderSchema.optional(),
  tier: DatasourceTierSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const DatasourceInterfaceListResponseSchema = z.object({
  interfaces: z.array(DatasourceInterfaceSummarySchema),
  /** Matches before `limit` is applied. */
  total: z.number().int().nonnegative(),
  asOf: z.iso.datetime({ offset: true }),
});

/** One probe sample. Deliberately coarse: no URLs, no request headers. */
export const DatasourceProbeSchema = z.object({
  id: z.string(),
  status: z.enum(["ok", "degraded", "failed"]),
  latencyMs: z.number().nonnegative(),
  httpStatus: z.number().int().nullable(),
  schemaOk: z.boolean(),
  rows: z.number().int().nonnegative(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  checkedAt: z.string(),
});
export type DatasourceProbe = z.infer<typeof DatasourceProbeSchema>;

export const DatasourceInterfaceDetailSchema = z.object({
  interface: DatasourceInterfaceSummarySchema.extend({
    /** JSON Schema of accepted params (null when the schema has no projection). */
    paramsSchema: DatasourceParamsSchemaSchema,
    /** Known-good params used by probes and examples. */
    sampleParams: z.record(z.string(), z.unknown()),
  }),
  /** Most recent probe for this interface (null before the first probe). */
  lastProbe: DatasourceProbeSchema.nullable(),
  /** Up to five most recent samples, newest first. */
  probes: z.array(DatasourceProbeSchema),
});

/**
 * One failed upstream attempt inside a degraded run.
 *
 * Surfaced so a client can explain *why* the payload came from the fallback
 * without exposing vendor URLs or transport details.
 */
export const DatasourceRunAttemptSchema = z.object({
  id: z.string(),
  errorCode: z.enum(DATASOURCE_ERROR_CODES),
  latencyMs: z.number().nonnegative(),
});

/**
 * `GET /api/v1/datasource/interfaces/{id}/run` result.
 *
 * `data` is the interface-specific normalised payload — its JSON Schema is the
 * `paramsSchema`/`response` contract exposed by the detail endpoint, so the
 * catalogue stays extensible without redeploying this route.
 */
export const DatasourceRunResponseSchema = z.object({
  /** Requested interface (also owns the cache entry). */
  id: z.string(),
  /** Interface that actually served `data` (the requested one, or a fallback). */
  usedId: z.string(),
  /** True when a fallback served this request because the primary failed. */
  degraded: z.boolean(),
  tier: z.enum(["certified", "probation", "blocked"]),
  /** True when the result is not certified (probation or blocked spare source). */
  probation: z.boolean(),
  notice: z.string().optional(),
  /** Failures that preceded the payload (empty on a primary-source success). */
  attempts: z.array(DatasourceRunAttemptSchema),
  data: z.unknown(),
  /** True when no upstream request was made for this call. */
  cached: z.boolean(),
  source: z.enum(["cache", "inflight", "upstream"]),
  latencyMs: z.number().nonnegative(),
  httpStatus: z.number().int(),
  checkedAt: z.iso.datetime({ offset: true }),
});

/** Per-interface aggregate of the latest probe report. */
export const DatasourceProbeSummaryRowSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  tier: DatasourceTierSchema.nullable(),
  samples: z.number().int().nonnegative(),
  ok: z.number().int().nonnegative(),
  degraded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  successRate: z.number().nonnegative(),
  p50LatencyMs: z.number().nonnegative(),
  p95LatencyMs: z.number().nonnegative(),
  lastStatus: z.enum(["ok", "degraded", "failed"]),
  recommendedTier: DatasourceTierSchema,
});

export const DatasourceProbeTotalsSchema = z.object({
  endpoints: z.number().int().nonnegative(),
  samples: z.number().int().nonnegative(),
  ok: z.number().int().nonnegative(),
  degraded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

export const DatasourceProbesResponseSchema = z.object({
  /** When the committed probe sweep ran; null when no report is available. */
  generatedAt: z.string().nullable(),
  note: z.string().nullable(),
  totals: DatasourceProbeTotalsSchema,
  interfaces: z.array(DatasourceProbeSummaryRowSchema),
});

/**
 * `POST /api/v1/datasource/probes/run` request body.
 *
 * The whole body is optional (a cron job can POST with no body); `samples` is
 * capped at 3 because a sweep is sequential and each extra round multiplies the
 * upstream load, including the 1.2s push2 cooldown.
 */
export const DatasourceProbeRunRequestSchema = z.object({
  samples: z.number().int().min(1).max(3).default(1),
});
export type DatasourceProbeRunRequest = z.infer<typeof DatasourceProbeRunRequestSchema>;

export const DatasourceTierPolicySchema = z.enum(TIER_POLICIES);

/** One tier write performed by a probe run (manual pin or report override). */
export const DatasourceTierChangeSchema = z.object({
  id: z.string().min(1),
  from: DatasourceTierSchema,
  to: DatasourceTierSchema,
  /** Which mechanism ordered the write: a pins file or the probe report. */
  source: z.enum(["pin", "overrides"]),
  reason: z.string().optional(),
  pinnedAt: z.string().optional(),
});

/** One recommendation the policy refused to apply. */
export const DatasourceTierSuppressedSchema = z.object({
  id: z.string().min(1),
  from: DatasourceTierSchema,
  to: DatasourceTierSchema,
  reason: z.enum(["would-upgrade", "would-downgrade", "same-tier"]),
});

/** One recommendation that could not be applied at all. */
export const DatasourceTierSkippedSchema = z.object({
  id: z.string().min(1),
  reason: z.enum(["unknown_endpoint", "invalid_pin", "invalid_override", "pinned"]),
});

/**
 * What a probe run did to the process-wide tiers.
 *
 * `applied` merges pin writes and report writes (each entry names its source),
 * `suppressed` is what the policy withheld, and `skipped` covers unknown /
 * malformed entries plus ids protected by a manual pin.
 */
export const DatasourceProbeRunTiersSchema = z.object({
  /** Effective override policy; echoes the resolved `DATASOURCE_TIER_POLICY`. */
  policy: DatasourceTierPolicySchema,
  applied: z.array(DatasourceTierChangeSchema),
  suppressed: z.array(DatasourceTierSuppressedSchema),
  skipped: z.array(DatasourceTierSkippedSchema),
});

/** In-memory aggregate of one run; same rows as a committed report's summary. */
export const DatasourceProbeRunSummarySchema = z.object({
  rows: z.array(DatasourceProbeSummaryRowSchema.omit({ title: true, tier: true })),
  totals: DatasourceProbeTotalsSchema,
});

/**
 * `POST /api/v1/datasource/probes/run` result.
 *
 * Deliberately mirrors the committed probe-report vocabulary (samples + summary
 * + tier decisions) without any upstream URL, request headers or token.
 */
export const DatasourceProbeRunResponseSchema = z.object({
  /** When the sweep started (ISO-8601, UTC). */
  ranAt: z.iso.datetime({ offset: true }),
  /** One entry per sample, in registration order. */
  results: z.array(DatasourceProbeSchema),
  summary: DatasourceProbeRunSummarySchema,
  tiers: DatasourceProbeRunTiersSchema,
});
