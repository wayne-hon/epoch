import type { RateLimitClass, TierOverride } from "./definition";
import {
  countRows,
  type EndpointDefinition,
  type EndpointTier,
  TierOverrideSchema,
} from "./definition";
import { isSupplemental } from "./endpoints/biying-manifest";
import { DatasourceError, type DatasourceErrorCode } from "./errors";
import { type ExecuteOptions, executeEndpoint } from "./execute";

/** A probe slower than this is reported as `degraded` rather than `ok`. */
export const DEFAULT_SLOW_LATENCY_MS = 1_500;

/**
 * Cooldown inserted *between* probes, by rate-limit class.
 *
 * The push2 wait is the AKTools lesson: a burst of Eastmoney quote requests
 * bans the source IP for minutes, so a sequential probe run must slow down
 * instead of fanning out.
 */
export const DEFAULT_PROBE_COOLDOWN_MS: Record<RateLimitClass, number> = {
  none: 0,
  vendor: 250,
  eastmoney_push2: 1_200,
};

export type ProbeStatus = "ok" | "degraded" | "failed";

export interface ProbeOptions {
  /** Injected transport; required in tests to stay offline. */
  fetchImpl?: ExecuteOptions["fetchImpl"];
  /** Injectable clock; defaults to `Date.now`. */
  now?: () => number;
  /** Params to probe with; defaults to the definition's `sampleParams`. */
  params?: Record<string, unknown>;
  timeoutMs?: number;
  /** Latency above which a successful probe is `degraded`. */
  slowLatencyMs?: number;
  /**
   * Host governor; pass the same instance the rest of the process uses so probe
   * traffic honours per-host spacing, daily budgets and the breaker.
   */
  governor?: ExecuteOptions["governor"];
}

export interface ProbeResult {
  id: string;
  status: ProbeStatus;
  latencyMs: number;
  httpStatus: number | null;
  schemaOk: boolean;
  rows: number;
  error?: string;
  errorCode?: DatasourceErrorCode;
  checkedAt: string;
}

export interface ProbeAllOptions extends Omit<ProbeOptions, "params"> {
  /** Wait function between probes; inject a no-op in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Per-class cooldown overrides. */
  cooldownMs?: Partial<Record<RateLimitClass, number>>;
  /** Called after each probe (progress logging / streaming results). */
  onResult?: (result: ProbeResult, definition: EndpointDefinition) => void;
}

export interface SummariseOptions {
  /** Share of successful samples required for `certified`. Defaults to 0.9. */
  certifiedSuccessRate?: number;
  /** p95 latency ceiling for `certified`, in ms. Defaults to 2000. */
  certifiedP95LatencyMs?: number;
}

export interface ProbeSummaryRow {
  id: string;
  samples: number;
  ok: number;
  degraded: number;
  failed: number;
  successRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  lastStatus: ProbeStatus;
  recommendedTier: EndpointTier;
}

export interface ProbeSummary {
  rows: ProbeSummaryRow[];
  totals: {
    endpoints: number;
    samples: number;
    ok: number;
    degraded: number;
    failed: number;
  };
}

/**
 * Probe one endpoint with its sample params (or explicit params).
 *
 * Never throws: an unreachable upstream, an HTTP error, a schema drift and a
 * bad sample all become `status: "failed"` with a classified `errorCode`, which
 * is what makes a probe report trustworthy — one bad endpoint must not abort
 * the sweep.
 */
export async function probeEndpoint(
  definition: EndpointDefinition,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const now = options.now ?? Date.now;
  const slowLatencyMs = options.slowLatencyMs ?? DEFAULT_SLOW_LATENCY_MS;
  const params = options.params ?? definition.sampleParams;
  const startedAt = now();

  try {
    const execution = await executeEndpoint(definition, params, {
      trigger: "probe",
      fetchImpl: options.fetchImpl,
      now,
      timeoutMs: options.timeoutMs,
      governor: options.governor,
    });
    const rows = readRowCount(definition, execution.data);
    return {
      id: definition.id,
      status: execution.latencyMs > slowLatencyMs ? "degraded" : "ok",
      latencyMs: execution.latencyMs,
      httpStatus: execution.httpStatus,
      schemaOk: true,
      rows,
      checkedAt: new Date(now()).toISOString(),
    };
  } catch (error) {
    const failure =
      error instanceof DatasourceError
        ? error
        : new DatasourceError(
            "network_error",
            `Endpoint "${definition.id}" probe failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
    return {
      id: definition.id,
      status: "failed",
      latencyMs: Math.max(0, now() - startedAt),
      httpStatus: failure.httpStatus ?? null,
      schemaOk: failure.code !== "schema_error",
      rows: 0,
      error: failure.message,
      errorCode: failure.code,
      checkedAt: new Date(now()).toISOString(),
    };
  }
}

/**
 * Probe several endpoints strictly sequentially.
 *
 * Sequential by design: these are public, unauthenticated upstreams, and the
 * only safe way to probe a push2-class interface is one at a time with a
 * cooldown. Results keep the input order.
 */
export async function probeAll(
  definitions: readonly EndpointDefinition[],
  options: ProbeAllOptions = {},
): Promise<ProbeResult[]> {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const cooldownMs: Record<RateLimitClass, number> = {
    ...DEFAULT_PROBE_COOLDOWN_MS,
    ...options.cooldownMs,
  };
  const probeOptions: ProbeOptions = {
    governor: options.governor,
    fetchImpl: options.fetchImpl,
    now: options.now,
    timeoutMs: options.timeoutMs,
    slowLatencyMs: options.slowLatencyMs,
  };

  const results: ProbeResult[] = [];
  for (let index = 0; index < definitions.length; index += 1) {
    const definition = definitions[index];
    if (!definition || isSupplemental(definition.id)) continue;
    const result = await probeEndpoint(definition, probeOptions);
    results.push(result);
    options.onResult?.(result, definition);
    const cooldown = cooldownMs[definition.rateLimitClass] ?? 0;
    if (index < definitions.length - 1 && cooldown > 0) await sleep(cooldown);
  }
  return results;
}

/**
 * Aggregate probe samples into per-endpoint success rate, latency percentiles
 * and a recommended tier. Recommendation only — promoting a definition stays an
 * explicit registry write (`setEndpointTier`).
 */
export function summariseProbes(
  results: readonly ProbeResult[],
  options: SummariseOptions = {},
): ProbeSummary {
  const certifiedSuccessRate = options.certifiedSuccessRate ?? 0.9;
  const certifiedP95LatencyMs = options.certifiedP95LatencyMs ?? 2_000;
  const grouped = new Map<string, ProbeResult[]>();
  for (const result of results) {
    const bucket = grouped.get(result.id);
    if (bucket) bucket.push(result);
    else grouped.set(result.id, [result]);
  }

  const rows: ProbeSummaryRow[] = [];
  for (const [id, samples] of grouped) {
    const ok = samples.filter((sample) => sample.status === "ok").length;
    const degraded = samples.filter((sample) => sample.status === "degraded").length;
    const failed = samples.filter((sample) => sample.status === "failed").length;
    const latencies = samples.map((sample) => sample.latencyMs).sort((a, b) => a - b);
    const successRate = samples.length === 0 ? 0 : (ok + degraded) / samples.length;
    const p50 = percentile(latencies, 0.5);
    const p95 = percentile(latencies, 0.95);
    rows.push({
      id,
      samples: samples.length,
      ok,
      degraded,
      failed,
      successRate,
      p50LatencyMs: p50,
      p95LatencyMs: p95,
      lastStatus: samples[samples.length - 1]?.status ?? "failed",
      recommendedTier: recommendTier(
        { successful: ok + degraded, failed, successRate, p95 },
        { certifiedSuccessRate, certifiedP95LatencyMs },
      ),
    });
  }

  rows.sort((left, right) => left.id.localeCompare(right.id));
  return {
    rows,
    totals: {
      endpoints: rows.length,
      samples: results.length,
      ok: results.filter((result) => result.status === "ok").length,
      degraded: results.filter((result) => result.status === "degraded").length,
      failed: results.filter((result) => result.status === "failed").length,
    },
  };
}

/**
 * - never succeeded → `blocked`
 * - all samples clean, fast enough → `certified`
 * - anything in between → `probation` (runnable, marked)
 */
function recommendTier(
  stats: { successful: number; failed: number; successRate: number; p95: number },
  limits: { certifiedSuccessRate: number; certifiedP95LatencyMs: number },
): EndpointTier {
  if (stats.successful === 0) return "blocked";
  if (
    stats.failed === 0 &&
    stats.successRate >= limits.certifiedSuccessRate &&
    stats.p95 <= limits.certifiedP95LatencyMs
  ) {
    return "certified";
  }
  return "probation";
}

/** Nearest-rank percentile over an ascending-sorted sample. */
function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(fraction * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

/**
 * Report keys that may carry per-endpoint tier recommendations.
 *
 * `interfaces` is the documented override shape; `tiers` and `summary.rows` are
 * what the committed probe CLI writes; `probes` is accepted because a report
 * may carry the recommendation on each sample. Every source is optional.
 */
const TIER_OVERRIDE_SOURCES = ["interfaces", "tiers", "probes"] as const;

/**
 * Extract tier overrides from a probe report of unknown shape.
 *
 * Deliberately tolerant: the loader feeds this whatever is on disk, so a stale
 * report, a renamed field or a hand-edited JSON must degrade to "fewer
 * overrides", never to an exception. Invalid entries (no id, unknown tier,
 * wrong type) are skipped; a later entry for the same id wins.
 */
export function parseTierOverrides(report: unknown): TierOverride[] {
  const overrides = new Map<string, TierOverride>();
  for (const candidate of tierCandidates(report)) {
    const parsed = readTierOverride(candidate);
    if (parsed) overrides.set(parsed.id, parsed);
  }
  return [...overrides.values()];
}

/** Tier overrides implied by an in-memory summary (same recommendation data). */
export function tierOverridesFromSummary(summary: ProbeSummary): TierOverride[] {
  return summary.rows.map((row) => ({ id: row.id, recommendedTier: row.recommendedTier }));
}

function tierCandidates(report: unknown): unknown[] {
  if (Array.isArray(report)) return report;
  if (typeof report !== "object" || report === null) return [];
  const record = report as Record<string, unknown>;
  const candidates: unknown[] = [];
  for (const key of TIER_OVERRIDE_SOURCES) {
    const value = record[key];
    if (Array.isArray(value)) candidates.push(...value);
  }
  const summary = record.summary;
  if (typeof summary === "object" && summary !== null) {
    const rows = (summary as Record<string, unknown>).rows;
    if (Array.isArray(rows)) candidates.push(...rows);
  }
  return candidates;
}

/**
 * One override per entry, accepting either `recommendedTier` (probe reports) or
 * a plain `tier` (hand-written override files).
 */
function readTierOverride(candidate: unknown): TierOverride | undefined {
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const record = candidate as Record<string, unknown>;
  const recommendedTier = record.recommendedTier ?? record.tier;
  const parsed = TierOverrideSchema.safeParse({ id: record.id, recommendedTier });
  return parsed.success ? parsed.data : undefined;
}

/** Row count from a probe payload; a broken counter must not fail the probe. */
function readRowCount(definition: EndpointDefinition, data: unknown): number {
  try {
    return definition.rows ? definition.rows(data) : countRows(data);
  } catch {
    return 0;
  }
}
