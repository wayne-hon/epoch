/**
 * Live probe runner for the built-in endpoint catalog.
 *
 * This is the "script/CLI" half of the probe story: CI stays offline (the probe
 * tests inject fixtures), while a human runs this against the real upstreams and
 * commits the resulting report.
 *
 * Usage (from the repo root):
 *
 *   pnpm --filter @epoch/datasource probe
 *
 *   node packages/datasource/node_modules/.bin/tsx packages/datasource/src/endpoints/probe-cli.ts \
 *     [--out docs/data/probe-report.json] [--samples 1] [--max-duration-ms 120000] [--write-tiers]
 *
 * `--write-tiers` additionally records `interfaces: [{ id, recommendedTier }]`
 * in the same report — the shape `loadTierOverrides()` (task-34) consumes to
 * apply probe results at registry/API startup. Existing fields (`probes`,
 * `tiers`, `summary`, …) are always written and never removed.
 *
 * Behaviour that matters for the vendors (see docs/operations/crawl-policy.md §2.3 and
 * docs/operations/probe-operations.md §九 — the access budget):
 * - strictly sequential, one request at a time;
 * - **one sample per endpoint by default** (`--samples 1`): a full 16-endpoint
 *   sweep costs ~20s, and extra samples double the upstream load without
 *   changing which endpoints are certified;
 * - sleep `>=350ms` between every two requests (the interface-layer floor) and
 *   the framework's 1200ms push2 cooldown for Eastmoney classes (applied on
 *   both sides of a push2 endpoint);
 * - a failed endpoint is sampled **once**: the ban lesson from M12 is that
 *   retrying a WAF block escalates it;
 * - the whole run is capped by `--max-duration-ms` (default **120000**, `0` =
 *   unlimited). When the deadline passes no new request starts and the report
 *   is still written; endpoints that were never sampled are reported as
 *   `skipped` (and keep their declared tier) — "not measured" is not "broken";
 * - the report records latency/status/rows/schema plus the declared tier and the
 *   tier the probe data would recommend.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { EndpointDefinition, EndpointTier, TierOverride } from "../definition";
import { createHostGovernor } from "../host-policy";
import {
  DEFAULT_PROBE_COOLDOWN_MS,
  type ProbeResult,
  probeEndpoint,
  summariseProbes,
} from "../probe";
import type { FetchLike } from "../transport";
import { builtinEndpoints as allEndpoints } from ".";
import { isSupplemental } from "./biying-manifest";

const builtinEndpoints = allEndpoints.filter((e) => !isSupplemental(e.id));

/** Floor between any two live requests, independent of the class cooldown. */
const MIN_REQUEST_INTERVAL_MS = 350;
/**
 * One sample per endpoint by default.
 *
 * A full sweep already costs ~20s of upstream time; a second sample doubles the
 * request count without changing the tier decision. Multi-sample runs are a
 * debugging tool, never the default (docs/operations/crawl-policy.md §2.3).
 */
const DEFAULT_SAMPLES = 1;
/**
 * Wall-clock cap for a whole sweep (2 minutes), so one slow upstream cannot turn
 * a "daily health check" into a long-running crawler. `0` disables the cap.
 */
const DEFAULT_MAX_DURATION_MS = 120_000;
const REQUEST_TIMEOUT_MS = 25_000;

interface CliOptions {
  outPath: string;
  samples: number;
  /** Stop starting new requests once this many ms have elapsed (0 = no cap). */
  maxDurationMs: number;
  /** Also write `interfaces: [{ id, recommendedTier }]` for tier overrides. */
  writeTiers: boolean;
}

interface TierRow {
  id: string;
  title: string;
  declaredTier: EndpointTier;
  recommendedTier: EndpointTier;
  status: string;
  latencyMs: number;
  httpStatus: number | null;
  rows: number;
  schemaOk: boolean;
  error?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let outPath = "docs/data/probe-report.json";
  let samples = DEFAULT_SAMPLES;
  let maxDurationMs = DEFAULT_MAX_DURATION_MS;
  let writeTiers = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if ((arg === "--out" || arg === "-o") && argv[index + 1]) {
      outPath = argv[index + 1] as string;
      index += 1;
    } else if (arg === "--samples" && argv[index + 1]) {
      samples = positiveInt(argv[index + 1], DEFAULT_SAMPLES);
      index += 1;
    } else if ((arg === "--max-duration-ms" || arg === "--max-duration") && argv[index + 1]) {
      // `0` is a documented escape hatch (unlimited); anything else is a cap.
      maxDurationMs = nonNegativeInt(argv[index + 1], DEFAULT_MAX_DURATION_MS);
      index += 1;
    } else if (arg === "--write-tiers") {
      writeTiers = true;
    }
  }
  return { outPath, samples, maxDurationMs, writeTiers };
}

/** Parse a `>= 1` integer argument, falling back instead of producing `NaN`. */
function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}

/** Parse a `>= 0` integer argument (`0` has meaning for the duration cap). */
function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** Repo root marker so relative report paths resolve like the API's do. */
function findRepositoryRoot(start: string): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(join(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(start);
    directory = parent;
  }
}

function resolveOutPath(outPath: string): string {
  return isAbsolute(outPath) ? outPath : resolve(findRepositoryRoot(process.cwd()), outPath);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function intervalFor(definition: EndpointDefinition): number {
  return Math.max(MIN_REQUEST_INTERVAL_MS, DEFAULT_PROBE_COOLDOWN_MS[definition.rateLimitClass]);
}

/**
 * Gap between two *different* endpoints: honour the slower of the two classes.
 *
 * A push2 endpoint must be preceded by its 1200ms cooldown as well as followed by
 * one, otherwise the request that arrives at Eastmoney is the one that trips the
 * WAF — the class describes the upstream being called, not the caller.
 */
function spacingBetween(previous: EndpointDefinition, next: EndpointDefinition): number {
  return Math.max(intervalFor(previous), intervalFor(next));
}

/**
 * One endpoint, up to `samples` live calls, stopping at the first failure or when
 * the run deadline has passed. Returns every probe sample produced for it.
 */
const probeGovernor = createHostGovernor();

async function probeDefinition(
  definition: EndpointDefinition,
  samples: number,
  fetchImpl: FetchLike,
  deadline: number,
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (let sample = 0; sample < samples; sample += 1) {
    if (sample > 0) {
      // A multi-sample run must not outlive the sweep's time budget.
      if (Date.now() >= deadline) break;
      await sleep(intervalFor(definition));
    }
    if (Date.now() >= deadline) break;
    const result = await probeEndpoint(definition, {
      fetchImpl,
      timeoutMs: REQUEST_TIMEOUT_MS,
      governor: probeGovernor,
    });
    results.push(result);
    process.stdout.write(
      `${result.status.padEnd(8)} ${String(result.latencyMs).padStart(6)}ms ` +
        `${String(result.httpStatus ?? "-").padStart(4)} rows=${String(result.rows).padStart(4)} ` +
        `${definition.id}${result.error ? `  ${result.error}` : ""}\n`,
    );
    if (result.status === "failed") break;
  }
  return results;
}

function tierRows(
  definitions: readonly EndpointDefinition[],
  results: readonly ProbeResult[],
  probed: ReadonlySet<string>,
): TierRow[] {
  const summary = summariseProbes(results);
  return definitions.map((definition) => {
    // A deadline-truncated sweep leaves endpoints unsampled. Reporting them as
    // `failed` would let a half run look like an outage; `skipped` + declared
    // tier keeps "not measured" distinct from "broken".
    if (!probed.has(definition.id)) {
      return {
        id: definition.id,
        title: definition.title,
        declaredTier: definition.tier,
        recommendedTier: definition.tier,
        status: "skipped",
        latencyMs: 0,
        httpStatus: null,
        rows: 0,
        schemaOk: false,
      };
    }
    const samples = results.filter((result) => result.id === definition.id);
    const last = samples[samples.length - 1];
    const row = summary.rows.find((candidate) => candidate.id === definition.id);
    return {
      id: definition.id,
      title: definition.title,
      declaredTier: definition.tier,
      recommendedTier: row?.recommendedTier ?? definition.tier,
      status: last?.status ?? "failed",
      latencyMs: last?.latencyMs ?? 0,
      httpStatus: last?.httpStatus ?? null,
      rows: last?.rows ?? 0,
      schemaOk: last?.schemaOk ?? false,
      ...(last?.error === undefined ? {} : { error: last.error }),
    };
  });
}

async function main(): Promise<void> {
  const { outPath, samples, maxDurationMs, writeTiers } = parseArgs(process.argv.slice(2));
  const target = resolveOutPath(outPath);
  const fetchImpl = (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("no global fetch available: run this CLI on Node >= 18");
  }

  const startedAt = Date.now();
  const deadline = maxDurationMs > 0 ? startedAt + maxDurationMs : Number.POSITIVE_INFINITY;
  const results: ProbeResult[] = [];
  const probed = new Set<string>();
  let stopReason: "max-duration" | null = null;
  console.log(
    `probing ${builtinEndpoints.length} endpoints, ${samples} sample(s) each, ` +
      `>=${MIN_REQUEST_INTERVAL_MS}ms spacing, push2 cooldown ${DEFAULT_PROBE_COOLDOWN_MS.eastmoney_push2}ms, ` +
      `budget ${maxDurationMs > 0 ? `${maxDurationMs}ms` : "unlimited"}` +
      `${writeTiers ? ", writing tier overrides" : ""}\n`,
  );

  for (let index = 0; index < builtinEndpoints.length; index += 1) {
    if (Date.now() >= deadline) {
      stopReason = "max-duration";
      break;
    }
    const definition = builtinEndpoints[index] as EndpointDefinition;
    if (index > 0) {
      const previous = builtinEndpoints[index - 1] as EndpointDefinition;
      const gap = spacingBetween(previous, definition);
      // Never overshoot the budget by a cooldown sleep, and re-check afterwards:
      // a sleep that consumed the remaining time means "stop, do not request".
      const remaining = deadline - Date.now();
      if (Number.isFinite(remaining)) {
        if (remaining <= 0) {
          stopReason = "max-duration";
          break;
        }
        await sleep(Math.min(gap, remaining));
        if (Date.now() >= deadline) {
          stopReason = "max-duration";
          break;
        }
      } else {
        await sleep(gap);
      }
    }
    const endpointResults = await probeDefinition(definition, samples, fetchImpl, deadline);
    if (endpointResults.length > 0) probed.add(definition.id);
    results.push(...endpointResults);
  }
  if (stopReason !== null) {
    console.log(
      `\nstopping: ${stopReason} budget (${maxDurationMs}ms) reached; ` +
        `${probed.size}/${builtinEndpoints.length} endpoint(s) sampled, report still written`,
    );
  }

  const summary = summariseProbes(results);
  const rows = tierRows(builtinEndpoints, results, probed);
  const interfaces: TierOverride[] = rows
    .filter((row) => probed.has(row.id))
    .map((row) => ({
      id: row.id,
      recommendedTier: row.recommendedTier,
    }));
  const report = {
    generatedAt: new Date().toISOString(),
    runner: "packages/datasource/src/endpoints/probe-cli.ts",
    note: "联网实测（真实上游）。请求串行、间隔 >=350ms，push2 类冷却 1200ms；默认每接口 1 次采样，失败接口只采样一次、不重试轰炸；整轮默认 2 分钟上限（--max-duration-ms），到点停止且未采样接口标 skipped。访问预算见 docs/operations/crawl-policy.md 与 docs/operations/probe-operations.md §九。",
    spacing: {
      minRequestIntervalMs: MIN_REQUEST_INTERVAL_MS,
      cooldownMs: DEFAULT_PROBE_COOLDOWN_MS,
      samplesPerEndpoint: samples,
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxDurationMs,
      stopAfterFirstFailure: true,
    },
    stopped: {
      reason: stopReason,
      elapsedMs: Date.now() - startedAt,
      probedEndpoints: probed.size,
      skippedEndpoints: rows.filter((row) => !probed.has(row.id)).map((row) => row.id),
    },
    declaredTiers: Object.fromEntries(
      builtinEndpoints.map((definition) => [definition.id, definition.tier]),
    ) satisfies Record<string, EndpointTier>,
    // `--write-tiers`: the machine-readable tier override list (task-34's
    // `loadTierOverrides()` reads `interfaces[].id` + `interfaces[].recommendedTier`).
    // Only endpoints that were actually sampled, so a truncated sweep cannot
    // rewrite tiers for interfaces it never touched.
    ...(writeTiers ? { interfaces } : {}),
    tiers: rows,
    probes: results,
    summary,
    elapsedMs: Date.now() - startedAt,
  };

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.log(
    "\nid                                 declared    recommended  status    latency  rows",
  );
  for (const row of rows) {
    console.log(
      `${row.id.padEnd(34)} ${row.declaredTier.padEnd(11)} ${row.recommendedTier.padEnd(12)} ` +
        `${row.status.padEnd(9)} ${String(row.latencyMs).padStart(6)}ms ${String(row.rows).padStart(5)}`,
    );
  }
  const sampled = rows.filter((row) => probed.has(row.id));
  const certified = sampled.filter((row) => row.recommendedTier === "certified").length;
  const skippedCount = rows.length - sampled.length;
  console.log(
    `\n${rows.length} endpoints: ${sampled.length} sampled (${certified} certified / ${sampled.length - certified} not certified)` +
      `${skippedCount > 0 ? `, ${skippedCount} skipped by the time budget` : ""}` +
      `${writeTiers ? "; tier overrides written under interfaces" : ""}`,
  );
  console.log(`report: ${target}`);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
}

export { main };
