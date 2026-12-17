import { releaseKey } from "./biying-schedule";
import { type CacheSource, endpointCacheKey, TtlCache } from "./cache";
import {
  type CapabilityChain,
  type CapabilityDescriptor,
  capabilityOfEndpoint,
  listCapabilities as listRegistryCapabilities,
  resolveCapabilityChain,
} from "./capabilities";
import type {
  EndpointDefinition,
  EndpointParams,
  EndpointSummary,
  EndpointTier,
} from "./definition";
import { countRows } from "./definition";
import { DatasourceError, type DatasourceErrorCode, formatIssues, issuePaths } from "./errors";
import {
  type EndpointExecution,
  type ExecutionAttempt,
  executeEndpoint,
  executeEndpointWithFallbacks,
} from "./execute";
import { HostGovernor, type HostState } from "./host-policy";
import {
  type EndpointQuery,
  type EndpointRegistry,
  endpointRegistry,
  type RunnableEndpoint,
} from "./registry";
import type { FetchLike } from "./transport";
import { defaultVendorEnv, disabledVendorIds, type VendorEnv, vendorOf } from "./vendors";

export interface DatasourceClientOptions {
  /** Registry to read from; defaults to the process-wide registry. */
  registry?: EndpointRegistry;
  /** Cache instance shared by all calls made through this client. */
  cache?: TtlCache;
  /** Injected transport; defaults to the runtime `fetch` at execution time. */
  fetchImpl?: FetchLike;
  /** Injectable clock for cache TTLs and `checkedAt`; defaults to `Date.now`. */
  now?: () => number;
  /** Default per-request abort deadline in ms. */
  timeoutMs?: number;
  /**
   * Env source for vendor resolution (`VENDOR_PRIORITY`, `VENDOR_DISABLE`,
   * `TUSHARE_TOKEN` in capability chains). Defaults to `process.env`, read per
   * call so a test can inject a deterministic environment.
   */
  env?: VendorEnv;
  /**
   * Host-level politeness governor shared by every request this client makes.
   *
   * Defaults to a fresh governor owned by this client (so the limits are shared
   * across its calls); pass an existing instance to share one cadence process-
   * wide, or `false` to opt out entirely (offline tests / a caller that paces
   * requests another way). The default governor reads this client's `now` but
   * sleeps on a real timer, so a frozen fake clock makes it wait the full
   * interval: tests should pass `false` or their own governor.
   */
  governor?: HostGovernor | false;
}

export interface RunEndpointOptions {
  /** Honour `cacheTtlSec` (default) or force a live read. */
  cache?: boolean;
  /** Caller cancellation. */
  signal?: AbortSignal;
  /** Per-call abort deadline override. */
  timeoutMs?: number;
}

export interface EndpointRun {
  /** Requested endpoint: also owns the cache entry and the params schema. */
  id: string;
  /** Endpoint that actually served the payload (`id`, or a declared fallback). */
  usedId: string;
  /**
   * Capability this run was requested through (`equity.daily.cn`); absent for a
   * legacy endpoint-id call. A capability run still reports a concrete `id`
   * (the resolved primary endpoint) plus `vendor`.
   */
  capability?: string;
  /** Vendor that served the payload; absent when the endpoint is unannotated. */
  vendor?: string;
  /** True when a fallback served this call because the primary failed. */
  degraded: boolean;
  tier: EndpointTier;
  /** True when the result is not certified; surface this to users. */
  probation: boolean;
  /** Warning text for degraded/probation results (absent otherwise). */
  notice?: string;
  /** Failures that preceded the payload (empty on a primary-source success). */
  attempts: ExecutionAttempt[];
  /** Normalised payload, validated by the endpoint's response schema. */
  data: unknown;
  httpStatus: number;
  /** Upstream latency; `0` for cache hits. */
  latencyMs: number;
  /** `cache`/`inflight` mean no upstream call was made for this invocation. */
  source: CacheSource;
  cached: boolean;
  checkedAt: string;
}

/**
 * The one entry point API routes and agent tools should use.
 *
 * Enforces the whitelist (`assertRunnable`), schema-validates params, applies
 * TTL caching with in-flight coalescing, and labels results with their tier.
 * There is deliberately no "run arbitrary url/function" method.
 */
export class DatasourceClient {
  readonly registry: EndpointRegistry;

  private readonly cache: TtlCache;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly now: () => number;
  private readonly timeoutMs: number | undefined;
  private readonly governor: HostGovernor | undefined;
  private readonly env: VendorEnv | undefined;

  constructor(options: DatasourceClientOptions = {}) {
    this.registry = options.registry ?? endpointRegistry;
    this.now = options.now ?? Date.now;
    this.cache = options.cache ?? new TtlCache({ now: this.now });
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs;
    this.env = options.env;
    this.governor =
      options.governor === false
        ? undefined
        : (options.governor ?? new HostGovernor({ now: this.now }));
  }

  /** Host-level counters of this client's governor (empty when disabled). */
  hostStates(): HostState[] {
    return this.governor === undefined ? [] : this.governor.hostStates();
  }

  list(query?: EndpointQuery): EndpointSummary[] {
    return this.registry.list(query);
  }

  get(id: string): EndpointDefinition | undefined {
    return this.registry.get(id);
  }

  /** Runnable gate for callers that only need the tier decision. */
  assertRunnable(id: string): RunnableEndpoint {
    return this.registry.assertRunnable(id);
  }

  /** Env used for vendor resolution (`VENDOR_PRIORITY`/`VENDOR_DISABLE`). */
  private vendorEnv(): VendorEnv {
    return this.env ?? defaultVendorEnv();
  }

  /** Capability an endpoint is annotated with, if any. */
  capabilityOf(endpointId: string): string | undefined {
    return capabilityOfEndpoint(endpointId, { registry: this.registry });
  }

  /** Every capability served by this client's registry, with availability. */
  listCapabilities(): CapabilityDescriptor[] {
    return listRegistryCapabilities({ registry: this.registry, env: this.vendorEnv() });
  }

  /** Resolve a capability to its ordered endpoint chain (no network access). */
  resolveCapability(capability: string): CapabilityChain {
    return resolveCapabilityChain(capability, {
      registry: this.registry,
      env: this.vendorEnv(),
    });
  }

  /**
   * Execute one endpoint **or one capability**.
   *
   * Resolution order:
   * 1. a registered endpoint id runs exactly as before (fully backward
   *    compatible: same cache key, same tier gate, same notice wording);
   * 2. otherwise the name is treated as a capability (`equity.daily.cn`), the
   *    chain is resolved from vendor metadata and endpoint tiers, and every
   *    chain member is tried in order with the existing fallback machinery.
   *
   * Capability runs additionally report `capability` and `vendor`; the cache
   * lives under a capability-scoped key so switching vendors never serves a
   * payload from the wrong source contract.
   */
  async run(
    capabilityOrId: string,
    params: EndpointParams = {},
    options: RunEndpointOptions = {},
  ): Promise<EndpointRun> {
    const definition = this.registry.get(capabilityOrId);
    if (definition !== undefined) return this.runEndpoint(definition, params, options);
    return this.runCapability(capabilityOrId, params, options);
  }

  private async runEndpoint(
    definition: EndpointDefinition,
    params: EndpointParams,
    options: RunEndpointOptions,
  ): Promise<EndpointRun> {
    const id = definition.id;
    if (definition.vendor === "biying" && disabledVendorIds(this.vendorEnv()).has("biying"))
      throw new DatasourceError("blocked_endpoint", "Biying is disabled.");
    const fallbacks = definition.fallbacks ?? [];
    // A blocked endpoint with no alternative keeps the legacy hard refusal;
    // with fallbacks declared the chain records `blocked_endpoint` and tries
    // the alternatives (a banned upstream still has a spare source).
    if (definition.tier === "blocked" && fallbacks.length === 0) {
      this.registry.assertRunnable(id);
    }

    const normalised = validateParams(definition, params);
    const ttlMs = options.cache === false ? 0 : definition.cacheTtlSec * 1_000;

    let execution: EndpointExecution;
    let source: CacheSource;
    // The cache key stays the *primary* id even when a fallback served the
    // call, so the same query has one entry no matter which source answered.
    if (ttlMs > 0) {
      const key = endpointCacheKey(id + releaseKey(id, this.now()), normalised);
      const outcome = await this.cache.fetch(key, ttlMs, () =>
        this.execute(definition, normalised, options),
      );
      execution = outcome.value;
      source = outcome.source;
    } else {
      execution = await this.execute(definition, normalised, options);
      source = "upstream";
    }

    const usedId = execution.usedId ?? id;
    const used = usedId === id ? definition : (this.registry.get(usedId) ?? definition);
    const degraded = usedId !== id;
    const attempts = execution.attempts ?? [];
    const notice = runNotice(id, usedId, used.tier, attempts);

    return {
      id,
      usedId,
      ...this.labels(used),
      degraded,
      tier: used.tier,
      probation: used.tier !== "certified",
      ...(notice === undefined ? {} : { notice }),
      attempts,
      data: execution.data,
      httpStatus: execution.httpStatus,
      latencyMs: source === "upstream" ? execution.latencyMs : 0,
      source,
      cached: source !== "upstream",
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Execute a capability through its resolved chain.
   *
   * The chain is injected into the existing fallback executor as one flat plan
   * (each member's own `fallbacks` are masked out), so capability resolution
   * remains the single authority on order: vendor priority first, then the
   * declared fallback graph, then spare tyres.
   */
  private async runCapability(
    capability: string,
    params: EndpointParams,
    options: RunEndpointOptions,
  ): Promise<EndpointRun> {
    const chain = this.resolveCapability(capability);
    if (chain.endpoints.length === 0 && chain.excluded.length === 0) {
      throw new DatasourceError(
        "unknown_endpoint",
        `Unknown endpoint or capability "${capability}"; only registered endpoints and annotated capabilities can be executed.`,
      );
    }
    if (!chain.runnable) {
      throw new DatasourceError(
        "blocked_endpoint",
        `Capability "${capability}" has no runnable source right now (spares: ${chain.spares.join(", ") || "none"}; excluded: ${chain.excluded.map((entry) => `${entry.id}:${entry.reason}`).join(", ") || "none"}).`,
      );
    }

    const definitions = chain.endpoints.map((endpointId) => this.registry.require(endpointId));
    const primary = definitions[0] as EndpointDefinition;
    const normalised = validateParams(primary, params);
    const ttlMs = options.cache === false ? 0 : primary.cacheTtlSec * 1_000;

    let execution: EndpointExecution;
    let source: CacheSource;
    if (ttlMs > 0) {
      const key = endpointCacheKey(
        capabilityCacheId(capability, chain.endpoints, primary.id, this.now()),
        normalised,
      );
      const outcome = await this.cache.fetch(key, ttlMs, () =>
        this.executeChain(definitions, normalised, options),
      );
      execution = outcome.value;
      source = outcome.source;
    } else {
      execution = await this.executeChain(definitions, normalised, options);
      source = "upstream";
    }

    const usedId = execution.usedId ?? primary.id;
    const used = usedId === primary.id ? primary : (this.registry.get(usedId) ?? primary);
    const degraded = usedId !== primary.id;
    const attempts = execution.attempts ?? [];
    const notice = runNotice(primary.id, usedId, used.tier, attempts);

    return {
      id: primary.id,
      usedId,
      capability: used.capability ?? capability,
      ...this.labels(used),
      degraded,
      tier: used.tier,
      probation: used.tier !== "certified",
      ...(notice === undefined ? {} : { notice }),
      attempts,
      data: execution.data,
      httpStatus: execution.httpStatus,
      latencyMs: source === "upstream" ? execution.latencyMs : 0,
      source,
      cached: source !== "upstream",
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  /** Explicit publisher update: never substitute a different vendor, never prime empty data. */
  async refreshFeed(id: string, params: EndpointParams) {
    const e = this.registry.require(id);
    if (
      e.vendor !== "biying" ||
      !e.capability ||
      e.tier === "blocked" ||
      this.resolveCapability(e.capability).primary !== id
    )
      throw new DatasourceError("blocked_endpoint", "Feed is not active");
    const values = validateParams(e, params);
    const at = this.now();
    const result = await executeEndpoint(e, values, {
      trigger: "subscription",
      fetchImpl: this.fetchImpl,
      governor: this.governor,
      now: this.now,
    });
    const rows = countRows(result.data);
    const chain = this.resolveCapability(e.capability);
    const partial =
      (result.data as { truncated?: boolean })?.truncated === true ||
      Number((result.data as { skipped?: number })?.skipped) > 0;
    if (rows && chain.primary === id) {
      const ttl = !partial && releaseKey(id, at) ? 86400000 : e.cacheTtlSec * 1000;
      for (const name of [
        id + releaseKey(id, at),
        capabilityCacheId(e.capability, chain.endpoints, id, at),
      ])
        this.cache.set(endpointCacheKey(name, values), result, ttl);
    }
    return {
      rows,
      truncated: partial,
    };
  }
  /** Capability/vendor labels for a result; both are omitted when unannotated. */
  private labels(definition: EndpointDefinition): { capability?: string; vendor?: string } {
    const capability = definition.capability ?? this.capabilityOf(definition.id);
    const vendor =
      definition.vendor ??
      vendorOf(definition.id, { registry: this.registry, env: this.vendorEnv() })?.id;
    return {
      ...(capability === undefined ? {} : { capability }),
      ...(vendor === undefined ? {} : { vendor }),
    };
  }

  private execute(
    definition: EndpointDefinition,
    params: EndpointParams,
    options: RunEndpointOptions,
  ): Promise<EndpointExecution> {
    return executeEndpointWithFallbacks(definition, params, {
      fetchImpl: this.fetchImpl,
      now: this.now,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
      governor: this.governor,
      resolve: (fallbackId) => this.registry.get(fallbackId),
    });
  }

  /**
   * Execute a resolved capability chain as one flat fallback plan.
   *
   * Clones every chain member with `fallbacks: []` and gives the primary the
   * rest of the chain as its declared fallbacks: the executor then walks exactly
   * the chain, and a member's own fallbacks can never leak a vendor back in that
   * capability resolution excluded (e.g. one disabled by `VENDOR_DISABLE`).
   */
  private executeChain(
    definitions: readonly EndpointDefinition[],
    params: EndpointParams,
    options: RunEndpointOptions,
  ): Promise<EndpointExecution> {
    const [first, ...rest] = definitions;
    const primary = first as EndpointDefinition;
    const clones = new Map<string, EndpointDefinition>();
    for (const definition of definitions)
      clones.set(definition.id, { ...definition, fallbacks: [] });
    const planned: EndpointDefinition = { ...primary, fallbacks: rest.map((entry) => entry.id) };
    return executeEndpointWithFallbacks(planned, params, {
      fetchImpl: this.fetchImpl,
      now: this.now,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
      governor: this.governor,
      resolve: (id) => clones.get(id),
    });
  }
}

/** Validate params against the endpoint that owns the run; throws `invalid_params`. */
function validateParams(definition: EndpointDefinition, params: EndpointParams): EndpointParams {
  const validated = definition.params.safeParse(params);
  if (!validated.success) {
    throw new DatasourceError(
      "invalid_params",
      `Invalid params for endpoint "${definition.id}": ${formatIssues(validated.error)}`,
      { issues: issuePaths(validated.error) },
    );
  }
  // Cache on the normalised params: defaults/transforms must not produce two
  // entries for what callers consider the same query.
  return validated.data as EndpointParams;
}

/**
 * Notice text for one run.
 *
 * The probation wording is kept byte-identical to the pre-fallback message so
 * existing clients (and their tests) keep recognising it.
 */
function runNotice(
  primaryId: string,
  usedId: string,
  usedTier: EndpointTier,
  attempts: readonly ExecutionAttempt[],
): string | undefined {
  const parts: string[] = [];
  if (usedId !== primaryId) {
    const cause: DatasourceErrorCode | undefined = attempts[0]?.errorCode;
    parts.push(
      `Endpoint "${primaryId}" failed${cause ? ` with ${cause}` : ""}; the fallback "${usedId}" served this request.`,
    );
  }
  if (usedTier === "probation") {
    parts.push(`Endpoint "${usedId}" is on probation: results are usable but not certified.`);
  } else if (usedTier === "blocked") {
    parts.push(
      `Endpoint "${usedId}" is marked blocked; it is used only as a spare source and the result is uncertified.`,
    );
  }
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** Convenience factory mirroring the other `create*` helpers in the repo. */
export function createDatasourceClient(options: DatasourceClientOptions = {}): DatasourceClient {
  return new DatasourceClient(options);
}

function capabilityCacheId(capability: string, chain: readonly string[], id: string, now: number) {
  return `capability:${capability}:${chain.join(",")}${releaseKey(id, now)}`;
}
