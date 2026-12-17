import { z } from "zod";
import { DatasourceError, formatIssues, issuePaths } from "./errors";
import type { FetchResponseLike } from "./transport";

/**
 * Declarative contract of one upstream data interface.
 *
 * Absorbed from AKTools' catalog/fetch split: a description is data (id,
 * category, provider, rate-limit class, cache TTL, schema, notes), while the
 * executable bits (`buildRequest` / `read` / `parse`) live behind explicit
 * functions on the same object. Nothing is callable unless it was declared
 * here and registered. That is the whitelist lesson: never expose an arbitrary
 * function name to the API or an agent.
 */

export const ENDPOINT_CATEGORIES = [
  "market",
  "equity",
  "index",
  "macro",
  "fund",
  "alternative",
] as const;
export type EndpointCategory = (typeof ENDPOINT_CATEGORIES)[number];
export const EndpointCategorySchema = z.enum(ENDPOINT_CATEGORIES);

export const ENDPOINT_PROVIDERS = [
  "eastmoney",
  "szse",
  "sse",
  "sina",
  "csi",
  "tencent",
  "cninfo",
  /** Paid vendor (Tushare Pro); credentials come from `TUSHARE_TOKEN`. */
  "tushare",
  /** Fuyao / 同花顺 OpenAPI; credentials come from `FUYAO_API_KEY`. */
  "fuyao",
  /** Biying (必盈数据); the licence travels in the request path, from `BY_API_KEY`. */
  "biying",
] as const;
export type EndpointProvider = (typeof ENDPOINT_PROVIDERS)[number];
export const EndpointProviderSchema = z.enum(ENDPOINT_PROVIDERS);

/**
 * `certified`: probed repeatedly, safe to expose.
 * `probation`: runnable but not yet proven; callers must surface the marker.
 * `blocked`: withdrawn (upstream ban, schema drift); execution is refused.
 */
export const ENDPOINT_TIERS = ["certified", "probation", "blocked"] as const;
export type EndpointTier = (typeof ENDPOINT_TIERS)[number];
export const EndpointTierSchema = z.enum(ENDPOINT_TIERS);

/**
 * Ordinal ranking of tiers, strongest first: `certified` > `probation` >
 * `blocked`. The numeric order is what makes "only apply downgrades" decidable
 * instead of a hand-maintained list of allowed transitions.
 */
const TIER_RANK: Readonly<Record<EndpointTier, number>> = {
  certified: 2,
  probation: 1,
  blocked: 0,
};

/** Ordinal rank of a tier: `blocked` 0, `probation` 1, `certified` 2. */
export function tierRank(tier: EndpointTier): number {
  return TIER_RANK[tier];
}

/** How `to` relates to `from`; `upgrade` means `to` is strictly stronger. */
export type TierRelation = "same" | "upgrade" | "downgrade";

/**
 * Compare two tiers by strength. Used by the override policy: a
 * `downgrade-only` report may demote an endpoint but never promote it back over
 * a manual, conservative demotion.
 */
export function tierRelation(from: EndpointTier, to: EndpointTier): TierRelation {
  const delta = tierRank(to) - tierRank(from);
  if (delta === 0) return "same";
  return delta > 0 ? "upgrade" : "downgrade";
}

/**
 * How a persisted override is allowed to change a tier:
 * - `all`: apply every recommendation (the pre-policy behaviour).
 * - `downgrade-only`: apply only strict demotions; promotions and same-tier
 *   recommendations are reported as suppressed.
 * - `upgrade-only`: apply only strict promotions.
 */
export const TIER_POLICIES = ["all", "downgrade-only", "upgrade-only"] as const;
export type TierPolicy = (typeof TIER_POLICIES)[number];
export const TierPolicySchema = z.enum(TIER_POLICIES);

/**
 * Resolve a raw policy string (typically `DATASOURCE_TIER_POLICY`) to a known
 * policy. Empty or unknown values fall back to `fallback` rather than silently
 * becoming `all`, so callers can choose the conservative default explicitly.
 */
export function resolveTierPolicy(raw: unknown, fallback: TierPolicy = "all"): TierPolicy {
  const candidate = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
  const parsed = TierPolicySchema.safeParse(candidate);
  return parsed.success ? parsed.data : fallback;
}

/**
 * One tier recommendation carried by a probe report.
 *
 * Overrides are data, not behaviour: a report can recommend a tier and an
 * operator can persist it, but only an explicit registry write changes a
 * definition (`applyTierOverrides`). Unknown ids and invalid tiers are skipped
 * by the loader so a stale report cannot prevent the API from starting.
 */
export interface TierOverride {
  id: string;
  recommendedTier: EndpointTier;
}

export const TierOverrideSchema = z.object({
  id: z.string().min(1),
  recommendedTier: EndpointTierSchema,
});

/**
 * One manual tier pin: an operator's explicit statement that an endpoint must
 * sit at a given tier regardless of what probe reports recommend.
 *
 * Pins outrank overrides (`applyTierOverrides` skips pinned ids), so a
 * conservative manual demotion cannot be undone by a stale report. They are
 * intent, not a lock: `setEndpointTier` still works after a pin, and the pin
 * only takes part when overrides are applied again.
 */
export interface TierPin {
  id: string;
  tier: EndpointTier;
  /** Why the pin exists (upstream ban, schema drift, deliberate conservatism). */
  reason?: string;
  /** ISO-8601 timestamp of the operator decision; optional in hand-written files. */
  pinnedAt?: string;
}

export const TierPinSchema = z.object({
  id: z.string().min(1),
  tier: EndpointTierSchema,
  reason: z.string().min(1).optional(),
  pinnedAt: z.string().min(1).optional(),
});

/** On-disk pin file shape: `{ "pins": [ { "id": ..., "tier": ... } ] }`. */
export interface TierPins {
  pins: TierPin[];
}

/**
 * Rate-limit class, adopted from AKTools' registry field:
 * - `none`: ordinary upstream, a small inter-request delay is enough.
 * - `eastmoney_push2`: Eastmoney quote servers ban the source IP for minutes
 *   after a burst; probe/execute must be serialised globally with a cooldown.
 * - `vendor`: vendor-specific throttling that is not the push2 ban.
 */
export const RATE_LIMIT_CLASSES = ["none", "eastmoney_push2", "vendor"] as const;
export type RateLimitClass = (typeof RATE_LIMIT_CLASSES)[number];
export const RateLimitClassSchema = z.enum(RATE_LIMIT_CLASSES);

/** Endpoint ids are dotted, lower-case and stable: `cn.equity.daily`. */
export const ENDPOINT_ID_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/**
 * Capability ids are dotted and describe *what data is wanted*, never who
 * serves it: `equity.daily.cn`, `index.quote.cn`. Several vendor endpoints can
 * serve one capability, which is what makes a paid source replaceable without
 * touching business callers.
 */
export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/** Vendor ids are flat, lower-case slugs: `eastmoney`, `tencent`, `tushare`. */
export const VENDOR_ID_PATTERN = /^[a-z][a-z0-9_]*$/;

/** Loose parameter record. The concrete shape is enforced by `params`. */
export type EndpointParams = Record<string, unknown>;

/** One HTTP request derived from validated params. */
export interface EndpointRequest {
  url: string;
  /** HTTP verb; defaults to `GET`. `POST` is needed by form-encoded vendors. */
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  /**
   * Request body for `POST` (typically `URLSearchParams.toString()`).
   * The endpoint declares the matching `Content-Type` header itself.
   */
  body?: string;
}

/** Metadata half of a definition — exactly the fields the zod schema covers. */
export interface EndpointDefinitionMeta {
  id: string;
  title: string;
  category: EndpointCategory;
  provider: EndpointProvider;
  /** Documentation or upstream URL (shown to humans, never fetched by this layer). */
  sourceUrl: string;
  /** Parameter schema; the only source of truth for accepted params. */
  params: z.ZodType;
  /** Params that are known to work — used by probes and examples. */
  sampleParams: EndpointParams;
  /** Schema of the *normalised* payload returned to callers. */
  response: z.ZodType;
  rateLimitClass: RateLimitClass;
  /** Cache TTL in seconds; `0` disables caching for this endpoint. */
  cacheTtlSec: number;
  authRequired: boolean;
  tier: EndpointTier;
  /**
   * Alternative endpoints (ids in the same registry) to try, in order, when
   * this one fails with a degradable error. Optional: an endpoint without
   * fallbacks behaves exactly as before.
   */
  fallbacks?: string[];
  /**
   * Capability this endpoint serves, dotted (`equity.daily.cn`).
   *
   * Business code calls the capability, never the endpoint id: the chain that
   * actually runs is resolved from the capability, so a vendor can be replaced
   * by editing metadata instead of every call site.
   */
  capability?: string;
  /** Vendor that serves this endpoint (`eastmoney`, `tencent`, `tushare`). */
  vendor?: string;
  /** Source caveats: adjustment, PIT limits, units. */
  notes: string;
}

/**
 * Executable half plus metadata. A definition is immutable data; the registry
 * may replace it when a tier changes but never mutates it in place.
 */
export interface EndpointDefinition extends EndpointDefinitionMeta {
  /** Map validated params to a request. Must be pure: called per execution. */
  buildRequest: (params: EndpointParams) => EndpointRequest;
  /** Read the transport body (default: `response.json()`). */
  read?: (response: FetchResponseLike, params: EndpointParams) => Promise<unknown>;
  /** Map a raw body to the normalised shape `response` validates (default: identity). */
  parse?: (raw: unknown) => unknown;
  /** Record count reported by the probe (default: `countRows`). */
  rows?: (data: unknown) => number;
}

/** Input accepted by `defineEndpoint`; `notes` is optional and defaults to `""`. */
export type EndpointDefinitionInput = Omit<EndpointDefinition, "notes"> & { notes?: string };

/** Whitelist description safe to serialise to API/agent callers. */
export interface EndpointSummary {
  id: string;
  title: string;
  category: EndpointCategory;
  provider: EndpointProvider;
  sourceUrl: string;
  tier: EndpointTier;
  rateLimitClass: RateLimitClass;
  cacheTtlSec: number;
  authRequired: boolean;
  /** Configured alternative endpoints (omitted when empty). */
  fallbacks?: string[];
  /** Capability served by this endpoint (omitted when not annotated). */
  capability?: string;
  /** Vendor serving this endpoint (omitted when not annotated). */
  vendor?: string;
  notes: string;
}

function isZodSchema(value: unknown): value is z.ZodType {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { parse?: unknown; safeParse?: unknown };
  return typeof candidate.parse === "function" && typeof candidate.safeParse === "function";
}

const ZodSchema = z.custom<z.ZodType>(isZodSchema, {
  message: 'must be a zod schema (typeof parse/safeParse === "function")',
});

/**
 * Declarative metadata, validated at definition time rather than at request
 * time: a typo in a category or an unparseable id must fail at import/startup,
 * not on the first user request.
 */
export const EndpointMetadataSchema = z.object({
  id: z.string().regex(ENDPOINT_ID_PATTERN, 'endpoint id must look like "cn.equity.daily"'),
  title: z.string().min(1),
  category: EndpointCategorySchema,
  provider: EndpointProviderSchema,
  sourceUrl: z.url(),
  params: ZodSchema,
  sampleParams: z.record(z.string(), z.unknown()),
  response: ZodSchema,
  rateLimitClass: RateLimitClassSchema,
  cacheTtlSec: z.number().int().min(0).max(86_400),
  authRequired: z.boolean(),
  tier: EndpointTierSchema,
  /**
   * Ordered alternative endpoints. Dotted ids only; existence and cycles are
   * checked when the fallback graph is resolved (the target may be registered
   * later than the definition that names it).
   */
  fallbacks: z
    .array(z.string().regex(ENDPOINT_ID_PATTERN, 'fallback id must look like "cn.equity.daily_tx"'))
    .max(8)
    .default([]),
  /** Capability served (`equity.daily.cn`); optional so old definitions stay valid. */
  capability: z
    .string()
    .regex(CAPABILITY_ID_PATTERN, 'capability must look like "equity.daily.cn"')
    .optional(),
  /** Vendor serving this endpoint (`eastmoney`, `tushare`); optional by design. */
  vendor: z.string().regex(VENDOR_ID_PATTERN, "vendor must be a lower-case slug").optional(),
  notes: z.string().default(""),
});

/**
 * Validate and freeze the declarative half of an endpoint, and prove that
 * `sampleParams` actually satisfy `params` (a probe that cannot build a request
 * is worse than no probe: it reports the vendor as failing).
 */
export function defineEndpoint(input: EndpointDefinitionInput): EndpointDefinition {
  let meta: z.output<typeof EndpointMetadataSchema>;
  try {
    meta = EndpointMetadataSchema.parse(input);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new DatasourceError(
        "invalid_definition",
        `Invalid endpoint definition${input.id ? ` for "${input.id}"` : ""}: ${formatIssues(error)}`,
        { cause: error, issues: issuePaths(error) },
      );
    }
    throw error;
  }

  if (typeof input.buildRequest !== "function") {
    throw new DatasourceError(
      "invalid_definition",
      `Endpoint "${meta.id}" must provide a buildRequest function.`,
    );
  }

  const sample = meta.params.safeParse(meta.sampleParams);
  if (!sample.success) {
    throw new DatasourceError(
      "invalid_definition",
      `sampleParams for endpoint "${meta.id}" do not satisfy its params schema: ${formatIssues(sample.error)}`,
      { issues: issuePaths(sample.error) },
    );
  }

  const fallbacks = meta.fallbacks ?? [];
  if (fallbacks.includes(meta.id)) {
    throw new DatasourceError(
      "invalid_definition",
      `Endpoint "${meta.id}" cannot list itself as a fallback; fallbacks must point at another endpoint.`,
    );
  }
  if (new Set(fallbacks).size !== fallbacks.length) {
    throw new DatasourceError(
      "invalid_definition",
      `Endpoint "${meta.id}" lists a fallback more than once: ${fallbacks.join(", ")}.`,
    );
  }

  return { ...input, ...meta } as EndpointDefinition;
}

/** Serialisable description; functions never leave the package. */
export function describeEndpoint(definition: EndpointDefinition): EndpointSummary {
  return {
    id: definition.id,
    title: definition.title,
    category: definition.category,
    provider: definition.provider,
    sourceUrl: definition.sourceUrl,
    tier: definition.tier,
    rateLimitClass: definition.rateLimitClass,
    cacheTtlSec: definition.cacheTtlSec,
    authRequired: definition.authRequired,
    ...(definition.fallbacks && definition.fallbacks.length > 0
      ? { fallbacks: [...definition.fallbacks] }
      : {}),
    ...(definition.capability === undefined ? {} : { capability: definition.capability }),
    ...(definition.vendor === undefined ? {} : { vendor: definition.vendor }),
    notes: definition.notes,
  };
}

/** JSON Schema of the endpoint params, for API docs and agent tool schemas. */
export function endpointParamsJsonSchema(
  definition: EndpointDefinition,
): Record<string, unknown> | null {
  try {
    const schema = z.toJSONSchema(definition.params, { io: "input" }) as Record<string, unknown>;
    delete schema.$schema;
    return schema;
  } catch {
    // Not every zod schema has a JSON Schema projection (transforms, refinements
    // over arbitrary types). Callers fall back to a permissive object schema.
    return null;
  }
}

/** Object keys that usually carry the record list of a normalised payload. */
const ROW_KEYS = [
  "bars",
  "rows",
  "symbols",
  "days",
  "items",
  "records",
  "constituents",
  "quotes",
  "categories",
  "series",
  "data",
  "list",
] as const;

/** Numeric keys used when a payload reports its own total instead of rows. */
const COUNT_KEYS = ["total", "count", "rowCount", "size"] as const;

/**
 * Best-effort record count of a normalised payload.
 *
 * Probes only need an order of magnitude ("did we get data?"), so this walks a
 * short list of conventional keys instead of asking every endpoint author to
 * implement a counter.
 */
export function countRows(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (typeof data !== "object" || data === null) return 0;
  const record = data as Record<string, unknown>;
  for (const key of ROW_KEYS) {
    const value = record[key];
    if (Array.isArray(value)) return value.length;
  }
  for (const key of COUNT_KEYS) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return Object.keys(record).length > 0 ? 1 : 0;
}
