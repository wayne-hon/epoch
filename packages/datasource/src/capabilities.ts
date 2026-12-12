import type { EndpointDefinition, EndpointTier } from "./definition";
import { type EndpointRegistry, endpointRegistry } from "./registry";
import {
  BUILTIN_VENDORS,
  DEFAULT_PAID_PRIORITY,
  defaultVendorEnv,
  disabledVendorIds,
  ENDPOINT_ANNOTATIONS,
  type EndpointAnnotation,
  priorityVendorIds,
  type Vendor,
  type VendorCostTier,
  type VendorEnv,
  vendorMissingEnv,
} from "./vendors";

/**
 * Capability resolution: "give me equity.daily.cn", not "call cn.equity.daily".
 *
 * A **capability** describes the data a caller needs (`equity.daily.cn`); one or
 * more vendor endpoints serve it. `resolveCapabilityChain` turns a capability
 * into an ordered endpoint chain using vendor metadata, endpoint tiers, the
 * declared fallback graph and the operator env (`VENDOR_PRIORITY`,
 * `VENDOR_DISABLE`), so replacing a free source with a paid one is a metadata
 * change rather than a call-site change.
 *
 * The resolution is pure and synchronous: it never probes, fetches or writes.
 * Execution of the returned chain is the client's job.
 */

/** One capability and the registered endpoints that serve it. */
export interface CapabilityDescriptor {
  /** Dotted capability id (`equity.daily.cn`). */ id: string;
  /** Registered endpoint ids serving it, in registration order. */
  endpoints: string[];
  /** Vendors with at least one endpoint here (deduplicated, first-seen order). */
  vendors: string[];
  /** Endpoints that can serve a request right now (primary first). */
  runnable: string[];
  /** True when at least one endpoint of this capability is runnable. */
  available: boolean;
}

/** Why an endpoint was removed from a capability chain. */
export interface CapabilitySkip {
  id: string;
  vendor?: string;
  reason: "vendor_disabled" | "vendor_unconfigured";
}

/**
 * The resolved chain for one capability.
 *
 * `endpoints` is the execution order: the primary source first, other usable
 * sources next, and blocked endpoints last as spare tyres. `primary` is the id
 * a caller should report as "the source we intended to use" — it is never a
 * pinned-blocked endpoint.
 */
export interface CapabilityChain {
  capability: string;
  /** Ordered endpoint ids (primary first, spare tyres last). */
  endpoints: string[];
  /** First runnable endpoint; `undefined` when the capability cannot run. */
  primary?: string;
  /** True when at least one chain member is runnable right now. */
  runnable: boolean;
  /** Endpoints that are only usable as a spare (blocked / pinned blocked). */
  spares: string[];
  /** Endpoints removed entirely, with the reason. */
  excluded: CapabilitySkip[];
  /** Vendor order that was applied (explicit `VENDOR_PRIORITY` first). */
  vendorOrder: string[];
}

export interface ResolveCapabilityOptions {
  /** Registry to read; defaults to the process-wide one. */
  registry?: EndpointRegistry;
  /** Vendor catalog override (tests / future dynamic catalogs); defaults to built-ins. */
  vendors?: readonly Vendor[];
  /** Env source for `VENDOR_PRIORITY` / `VENDOR_DISABLE`; defaults to `process.env`. */
  env?: VendorEnv;
  /**
   * Annotation fallback for definitions that were registered without going
   * through `annotateEndpoint`. Defaults to the central table.
   */
  annotations?: Readonly<Record<string, EndpointAnnotation>>;
}

/** One endpoint considered while resolving a capability chain. */
interface Candidate {
  definition: EndpointDefinition;
  id: string;
  vendor?: string;
  tier: EndpointTier;
  /** Index in the declared preference order (fallback graph walk). */
  baseIndex: number;
  /** Operator pin says "blocked": never a primary source, may be a spare. */
  pinnedBlocked: boolean;
}

/** Effective vendor of a definition (own field first, central table second). */
function vendorOfDefinition(
  definition: EndpointDefinition,
  annotations: Readonly<Record<string, EndpointAnnotation>>,
): string | undefined {
  return definition.vendor ?? annotations[definition.id]?.vendor;
}

/** Effective capability of a definition (own field first, central table second). */
function capabilityOfDefinition(
  definition: EndpointDefinition,
  annotations: Readonly<Record<string, EndpointAnnotation>>,
): string | undefined {
  return definition.capability ?? annotations[definition.id]?.capability;
}

/**
 * Vendor order over an arbitrary catalog: explicit `VENDOR_PRIORITY` entries
 * first, then paid vendors before free ones, then catalog order.
 */
function orderVendorIds(vendors: readonly Vendor[], env: VendorEnv): string[] {
  const configured = priorityVendorIds(env);
  // Product default when the operator sets nothing: Biying heads the paid group.
  const explicit = configured.length > 0 ? configured : [...DEFAULT_PAID_PRIORITY];
  const explicitSet = new Set(explicit);
  const remaining = [...vendors]
    .sort((left, right) => {
      const paid = costRank(right.costTier) - costRank(left.costTier);
      if (paid !== 0) return paid;
      return vendors.indexOf(left) - vendors.indexOf(right);
    })
    .map((vendor) => vendor.id)
    .filter((id) => !explicitSet.has(id));
  return [...explicit, ...remaining];
}

function costRank(costTier: VendorCostTier): number {
  return costTier === "paid" ? 1 : 0;
}

const TIER_RANK: Readonly<Record<EndpointTier, number>> = {
  certified: 2,
  probation: 1,
  blocked: 0,
};

/** Registered endpoints serving one capability, in registry order. */
export function capabilityEndpoints(
  capabilityId: string,
  options: ResolveCapabilityOptions = {},
): EndpointDefinition[] {
  const registry = options.registry ?? endpointRegistry;
  const annotations = options.annotations ?? ENDPOINT_ANNOTATIONS;
  return registry
    .listDefinitions()
    .filter((definition) => capabilityOfDefinition(definition, annotations) === capabilityId);
}

/**
 * Ordered execution chain for one capability.
 *
 * Precedence (documented in `docs/design/vendor-abstraction.md`):
 *
 * 1. Vendors disabled by `VENDOR_DISABLE` and paid vendors missing their
 *    `requiresEnv` credentials are removed entirely (`excluded`).
 * 2. Usable paid endpoints come first (a bought feed is preferred), ordered by
 *    `VENDOR_PRIORITY` / the default paid-first order.
 * 3. Other usable endpoints follow the declared fallback graph (`fallbacks`),
 *    which is the operator's stated preference; an explicit `VENDOR_PRIORITY`
 *    overrides that order.
 * 4. Blocked endpoints (including operator-pinned ones) are appended as spare
 *    tyres. A pinned-blocked endpoint is never the primary source, and it is
 *    placed after every other spare.
 * 5. A capability with no runnable endpoint returns `runnable: false` and a
 *    chain of spares; the client refuses to execute it.
 */
export function resolveCapabilityChain(
  capabilityId: string,
  options: ResolveCapabilityOptions = {},
): CapabilityChain {
  const registry = options.registry ?? endpointRegistry;
  const vendors = options.vendors ?? BUILTIN_VENDORS;
  const env = options.env ?? defaultVendorEnv();
  const annotations = options.annotations ?? ENDPOINT_ANNOTATIONS;
  const vendorOrder = orderVendorIds(vendors, env);
  const vendorIndex = new Map(vendorOrder.map((id, index) => [id, index]));
  const vendorById = new Map(vendors.map((vendor) => [vendor.id, vendor]));
  // Product policy (2026-12-09): **Biying first everywhere** — it is the only
  // paid source, so its data is the reference when it can serve. The promotion
  // is a bucket: preferred vendors lead in their listed order, every other
  // vendor keeps its declared fallback order (a global `vendorOrder` sort would
  // reshuffle the free sources among themselves, e.g. 东财 first).
  // `VENDOR_PRIORITY` replaces the preferred list entirely.
  const configuredPriority = priorityVendorIds(env);
  const preferredOrder =
    configuredPriority.length > 0 ? configuredPriority : [...DEFAULT_PAID_PRIORITY];
  const preferredRank = new Map(preferredOrder.map((id, index) => [id, index]));
  const definitions = capabilityEndpoints(capabilityId, {
    registry,
    annotations,
  });

  const excluded: CapabilitySkip[] = [];
  const candidates: Candidate[] = [];

  for (const definition of definitions) {
    const vendor = vendorOfDefinition(definition, annotations);
    const pin = registry.pinOf(definition.id);
    const pinnedBlocked = pin !== undefined && pin.tier === "blocked";
    if (vendor !== undefined && vendorById.has(vendor)) {
      const metadata = vendorById.get(vendor) as Vendor;
      if (disabledVendorIds(env).has(vendor)) {
        excluded.push({ id: definition.id, vendor, reason: "vendor_disabled" });
        continue;
      }
      if (vendorMissingEnv(metadata, env).length > 0) {
        excluded.push({ id: definition.id, vendor, reason: "vendor_unconfigured" });
        continue;
      }
      if (metadata.status === "disabled") {
        excluded.push({ id: definition.id, vendor, reason: "vendor_disabled" });
        continue;
      }
    }
    candidates.push({
      definition,
      id: definition.id,
      ...(vendor === undefined ? {} : { vendor }),
      tier: definition.tier,
      baseIndex: candidates.length,
      pinnedBlocked,
    });
  }

  const baseOrder = fallbackPreferenceOrder(candidates);
  baseOrder.forEach((candidate, index) => {
    candidate.baseIndex = index;
  });

  const usable = candidates.filter(
    (candidate) => candidate.tier !== "blocked" && !candidate.pinnedBlocked,
  );
  const spares = candidates.filter(
    (candidate) => candidate.tier === "blocked" || candidate.pinnedBlocked,
  );

  const vendorIndexFor = (candidate: Candidate): number =>
    candidate.vendor === undefined
      ? vendorOrder.length
      : (vendorIndex.get(candidate.vendor) ?? vendorOrder.length);

  const paidReady = usable
    .filter((candidate) => costOf(candidate, vendorById) === "paid")
    .sort(
      (left, right) =>
        vendorIndexFor(left) - vendorIndexFor(right) ||
        TIER_RANK[right.tier] - TIER_RANK[left.tier] ||
        left.baseIndex - right.baseIndex,
    );

  const preferredRankOf = (candidate: Candidate): number =>
    candidate.vendor === undefined
      ? preferredOrder.length
      : (preferredRank.get(candidate.vendor) ?? preferredOrder.length);

  const freeReady = usable
    .filter((candidate) => costOf(candidate, vendorById) !== "paid")
    .sort((left, right) => {
      const preferred = preferredRankOf(left) - preferredRankOf(right);
      if (preferred !== 0) return preferred;
      return left.baseIndex - right.baseIndex || TIER_RANK[right.tier] - TIER_RANK[left.tier];
    });

  // Spares: ordinary blocked endpoints in declared order, pinned-blocked last
  // so an operator's "do not use as primary" survives even among spares.
  const spareOrder = [...spares].sort((left, right) => {
    const pinnedDelta = Number(left.pinnedBlocked) - Number(right.pinnedBlocked);
    if (pinnedDelta !== 0) return pinnedDelta;
    return left.baseIndex - right.baseIndex;
  });

  const chain = [...paidReady, ...freeReady, ...spareOrder];
  const endpoints = chain.map((candidate) => candidate.id);
  const runnable = paidReady.length + freeReady.length > 0;

  return {
    capability: capabilityId,
    endpoints,
    ...(runnable ? { primary: (chain[0] as Candidate).id } : {}),
    runnable,
    spares: spareOrder.map((candidate) => candidate.id),
    excluded,
    vendorOrder,
  };
}

function costOf(candidate: Candidate, vendorById: Map<string, Vendor>): VendorCostTier {
  if (candidate.vendor === undefined) return "free";
  return vendorById.get(candidate.vendor)?.costTier ?? "free";
}

/**
 * Declared preference order over a capability's endpoints: roots first (an
 * endpoint that no other endpoint lists as a fallback), then the fallback graph
 * depth-first, then anything unreachable in registration order.
 *
 * This is the same flattening the executor applies to `fallbacks`, restricted
 * to the capability's own endpoints and tolerant of dangling ids (resolution
 * does not fetch, so a missing fallback is simply not part of the chain).
 */
function fallbackPreferenceOrder(candidates: readonly Candidate[]): Candidate[] {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const referenced = new Set<string>();
  for (const candidate of candidates) {
    for (const fallbackId of candidate.definition.fallbacks ?? []) {
      if (byId.has(fallbackId)) referenced.add(fallbackId);
    }
  }

  const order: Candidate[] = [];
  const seen = new Set<string>();

  const walk = (candidate: Candidate): void => {
    if (seen.has(candidate.id)) return;
    seen.add(candidate.id);
    order.push(candidate);
    for (const fallbackId of candidate.definition.fallbacks ?? []) {
      const target = byId.get(fallbackId);
      // Cycles cannot recurse: `seen` short-circuits them. A dangling fallback
      // id is simply not part of this capability's chain.
      if (target === undefined) continue;
      walk(target);
    }
  };

  for (const candidate of candidates) {
    if (referenced.has(candidate.id)) continue;
    walk(candidate);
  }
  // Endpoints only reachable through a cycle (or through an excluded vendor)
  // still belong in the chain; append them in registration order.
  for (const candidate of candidates) {
    if (!seen.has(candidate.id)) walk(candidate);
  }
  return order;
}

/**
 * Every capability declared by the registry, with its endpoints and current
 * availability. Sorted by capability id so a `/capabilities` surface is stable.
 */
export function listCapabilities(options: ResolveCapabilityOptions = {}): CapabilityDescriptor[] {
  const registry = options.registry ?? endpointRegistry;
  const annotations = options.annotations ?? ENDPOINT_ANNOTATIONS;
  const grouped = new Map<string, EndpointDefinition[]>();
  for (const definition of registry.listDefinitions()) {
    const capability = capabilityOfDefinition(definition, annotations);
    if (capability === undefined) continue;
    const bucket = grouped.get(capability);
    if (bucket === undefined) grouped.set(capability, [definition]);
    else bucket.push(definition);
  }

  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([capability, definitions]) => {
      const chain = resolveCapabilityChain(capability, options);
      const vendors: string[] = [];
      for (const definition of definitions) {
        const vendor = vendorOfDefinition(definition, annotations);
        if (vendor !== undefined && !vendors.includes(vendor)) vendors.push(vendor);
      }
      return {
        id: capability,
        endpoints: definitions.map((definition) => definition.id),
        vendors,
        runnable: chain.endpoints.slice(0, chain.endpoints.length - chain.spares.length),
        available: chain.runnable,
      };
    });
}

/**
 * Capability a caller can use for an endpoint, or `undefined` when the endpoint
 * is unannotated. Convenience for migration tooling: "is this legacy id already
 * capability-backed?".
 */
export function capabilityOfEndpoint(
  endpointId: string,
  options: ResolveCapabilityOptions = {},
): string | undefined {
  const registry = options.registry ?? endpointRegistry;
  const annotations = options.annotations ?? ENDPOINT_ANNOTATIONS;
  const definition = registry.get(endpointId);
  if (definition !== undefined) return capabilityOfDefinition(definition, annotations);
  return annotations[endpointId]?.capability;
}
