import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  applyTierOverrides,
  applyTierPins,
  type EndpointDefinition,
  type EndpointRegistry,
  type EndpointTier,
  endpointRegistry,
  isSupplemental,
  loadTierPins,
  type ProbeResult,
  type ProbeSummary,
  probeAll,
  resolveTierPolicy,
  summariseProbes,
  type TierOverride,
  type TierOverrideApplication,
  type TierPinApplication,
  type TierPolicy,
  tierOverridesFromSummary,
} from "@epoch/datasource";
import { marketGovernor } from "./client";

/**
 * In-process probe scheduler: the "daily check-up" without a human curl.
 *
 * `POST /api/v1/datasource/probes/run` made a sweep *possible* on demand; this
 * module makes it *automatic*. A timer fires on a fixed interval, runs the same
 * pipeline as the admin route (`probeAll` → `summariseProbes` → pins →
 * policy-gated overrides), and optionally persists the result through an atomic
 * JSON write so the report on disk is refreshed without a restart.
 *
 * Deliberate properties:
 *
 * - **No boot-time upstream hit**: the first sweep waits `initialDelayMs`
 *   (default 60s), so a crash-looping API cannot hammer public vendors.
 * - **One sweep at a time per scheduler**: a tick that lands while the previous
 *   sweep is still running is skipped and logged, never queued. A sweep can run
 *   for minutes on bad networks; overlapping sweeps would double the upstream
 *   load and produce interleaved tier writes.
 * - **Never fatal**: every tick catches its own errors (transport, registry,
 *   report write) and logs them; the next interval still fires.
 * - **Never keeps the process alive**: the timer is `unref()`'d, so it does not
 *   delay shutdown when the HTTP server is the only thing running.
 * - **Off by default**: the API only builds one when
 *   `DATASOURCE_PROBE_INTERVAL_MIN > 0`; see `apps/api/src/index.ts`.
 */

/** Default first-sweep delay: do not probe upstreams while the API boots. */
export const DEFAULT_INITIAL_DELAY_MS = 60_000;

/** Runner seam: one sequential sweep over the registry's whitelist. */
export type ProbeRunner = (definitions: readonly EndpointDefinition[]) => Promise<ProbeResult[]>;

/** Where the reports are written; production uses `atomicReportWriter`. */
export type ProbeReportWriter = (report: ProbeReportPayload) => Promise<void>;

/**
 * Minimal structured logger surface (pino's `Logger` satisfies it).
 *
 * Kept structural instead of importing pino's type so tests can pass a plain
 * recorder object, exactly like the route does with `c.get("logger")`.
 */
export interface ProbeSchedulerLogger {
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
}

/** One interface's tier picture inside a written report (CLI-compatible shape). */
export interface ProbeReportTierRow {
  id: string;
  title: string;
  /** Tier snapshot from the registry before this run applied pins/overrides. */
  declaredTier: EndpointTier;
  /** Tier the probe samples of this run recommend. */
  recommendedTier: EndpointTier;
  status: ProbeResult["status"];
  latencyMs: number;
  httpStatus: number | null;
  rows: number;
  schemaOk: boolean;
  error?: string;
}

/** One tier write performed by a sweep, tagged with its trigger. */
export interface ProbeTierChange {
  id: string;
  from: EndpointTier;
  to: EndpointTier;
  source: "pin" | "overrides";
  reason?: string;
  pinnedAt?: string;
}

/** What the sweep did to the process-wide tiers (audit trail for the report). */
export interface ProbeRunTierDecisions {
  policy: TierPolicy;
  applied: ProbeTierChange[];
  suppressed: TierOverrideApplication["suppressed"];
  skipped: Array<
    TierPinApplication["skipped"][number] | TierOverrideApplication["skipped"][number]
  >;
}

/**
 * The JSON written to `DATASOURCE_PROBE_REPORT`.
 *
 * `probes` / `summary` / `tiers` / `interfaces` mirror the structure the probe
 * CLI writes, so the file is interchangeable: `GET /probes` reads
 * `probes` + `summary`, and `DATASOURCE_APPLY_TIERS=1` reads the tier
 * recommendations from `interfaces` / `tiers` at the next startup.
 */
export interface ProbeReportPayload {
  generatedAt: string;
  runner: string;
  note: string;
  declaredTiers: Record<string, EndpointTier>;
  probes: ProbeResult[];
  summary: ProbeSummary;
  tiers: ProbeReportTierRow[];
  interfaces: TierOverride[];
  tierDecisions: ProbeRunTierDecisions;
  intervalMs: number;
  elapsedMs: number;
}

export interface ProbeSchedulerOptions {
  observe?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Milliseconds between sweep starts; must be positive. */
  intervalMs: number;
  /** Delay before the first sweep; defaults to 60s. */
  initialDelayMs?: number;
  /** Sweep itself; defaults to a sequential `probeAll` over the registry. */
  runProbe?: ProbeRunner;
  /** Atomic report writer (see `atomicReportWriter`); omit to keep results in memory. */
  writeReport?: ProbeReportWriter;
  logger: ProbeSchedulerLogger;
  /** Injectable clock; defaults to `Date.now`. */
  now?: () => number;
  /** Registry the sweep reads and the tiers are applied to; defaults to the global one. */
  registry?: EndpointRegistry;
  /** Manual pins file; defaults to `DATASOURCE_TIER_PINS` or `config/tier-pins.json`. */
  pinsPath?: string;
  /** Injectable pin-file reader; tests use it to stay off the filesystem. */
  readPinsFile?: (path: string) => Promise<string>;
  /** Override policy; defaults to `DATASOURCE_TIER_POLICY` resolved per sweep. */
  policy?: TierPolicy;
}

export interface ProbeScheduler {
  /** Arm the first timer (delayed by `initialDelayMs`) and return the stop function. */
  start(): () => void;
  /** Disarm the timer; an in-flight sweep finishes but nothing is rescheduled. */
  stop(): void;
  /** True between `start()` and `stop()`; a sweep may or may not be in flight. */
  readonly running: boolean;
  readonly intervalMs: number;
  readonly initialDelayMs: number;
}

const REPORT_RUNNER = "apps/api/src/datasource/scheduler.ts";

const REPORT_NOTE =
  "进程内定时探针（scheduler）：串行 probeAll、每接口 1 次采样、失败不重试；分级先应用人工 pin，再按 DATASOURCE_TIER_POLICY（默认 downgrade-only）应用报告建议。结构兼容 packages/datasource 的 probe CLI（probes / summary / tiers / interfaces）。";

/** Repo root marker, same convention as the API's probe-report resolution. */
const REPOSITORY_MARKER = "pnpm-workspace.yaml";
const DEFAULT_PINS_PATH = "config/tier-pins.json";

/**
 * Resolve a configured path against the repository root.
 *
 * The API is usually started with the package directory as cwd (`pnpm
 * --filter @epoch/api start`), while `DATASOURCE_PROBE_REPORT` /
 * `DATASOURCE_TIER_PINS` are documented as repo-relative (`docs/operations/tier-policy.md`),
 * so a plain `resolve(cwd, path)` would write into `apps/api/docs/...`.
 */
function resolveFromRepositoryRoot(configured: string): string {
  if (isAbsolute(configured)) return configured;
  let directory = resolve(process.cwd());
  for (;;) {
    if (existsMarker(join(directory, REPOSITORY_MARKER))) return resolve(directory, configured);
    const parent = dirname(directory);
    if (parent === directory) return resolve(process.cwd(), configured);
    directory = parent;
  }
}

function existsMarker(path: string): boolean {
  try {
    // `statSync` rather than an async call: this runs while resolving a path in
    // the writer factory, and the walk is a handful of syscalls at most.
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Every registered definition, in registration order (the sweep's whitelist). */
function registeredDefinitions(registry: EndpointRegistry): EndpointDefinition[] {
  const definitions: EndpointDefinition[] = [];
  for (const id of registry.ids()) {
    const definition = registry.get(id);
    if (definition && !isSupplemental(id)) definitions.push(definition);
  }
  return definitions;
}

/**
 * Default runner: one sequential `probeAll` sweep.
 *
 * Sequential with the framework's per-class cooldowns (1200ms for Eastmoney
 * push2) is the only safe way to touch these public upstreams. A failing
 * endpoint is sampled once: retrying a WAF block escalates it.
 */
async function defaultRunProbe(definitions: readonly EndpointDefinition[]): Promise<ProbeResult[]> {
  return probeAll(definitions, { governor: marketGovernor });
}

/** Build the report's per-interface rows from a sweep (same shape as the CLI). */
function tierRows(
  definitions: readonly EndpointDefinition[],
  results: readonly ProbeResult[],
  summary: ProbeSummary,
): ProbeReportTierRow[] {
  return definitions.map((definition) => {
    const samples = results.filter((result) => result.id === definition.id);
    const last = samples[samples.length - 1];
    const row = summary.rows.find((candidate) => candidate.id === definition.id);
    return {
      id: definition.id,
      title: definition.title,
      // `definitions` holds pre-run snapshots: `setTier` replaces registry
      // entries instead of mutating them, so this is the declared tier.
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

/**
 * Create a probe scheduler. Nothing runs until `start()` is called, and
 * `start()` returns its own `stop()` for the shutdown path.
 */
export function createProbeScheduler(options: ProbeSchedulerOptions): ProbeScheduler {
  const { intervalMs, logger } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(
      `probe scheduler intervalMs must be a positive number of milliseconds, got ${String(intervalMs)}`,
    );
  }
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  if (!Number.isFinite(initialDelayMs) || initialDelayMs < 0) {
    throw new RangeError(
      `probe scheduler initialDelayMs must be zero or positive, got ${String(initialDelayMs)}`,
    );
  }

  const now = options.now ?? Date.now;
  const registry = options.registry ?? endpointRegistry;
  const runProbe = options.runProbe ?? defaultRunProbe;
  const writeReport = options.writeReport;

  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let inFlight = false;

  function pinsFile(): string {
    const configured = options.pinsPath ?? process.env.DATASOURCE_TIER_PINS?.trim() ?? "";
    return resolveFromRepositoryRoot(configured.length > 0 ? configured : DEFAULT_PINS_PATH);
  }

  function clearTimer(): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  }

  function arm(delayMs: number): void {
    const handle = setTimeout(() => {
      tick();
    }, delayMs);
    // The scheduler must never be the reason a shutting-down process stays
    // alive, so the timer does not hold a ref to the event loop.
    handle.unref();
    timer = handle;
  }

  /**
   * One pipeline, identical in intent to the admin route. Stages are ordered:
   * sweep → aggregate → pins (operator intent wins) → policy-gated overrides →
   * report. A stage failure aborts this sweep only; `execute` logs and the next
   * interval starts a fresh one.
   */
  async function runOnce(): Promise<ProbeReportPayload> {
    const startedAt = now();
    const definitions = registeredDefinitions(registry);
    const declaredTiers = Object.fromEntries(
      definitions.map((definition) => [definition.id, definition.tier] as const),
    ) satisfies Record<string, EndpointTier>;

    const results = await runProbe(definitions);
    const summary = summariseProbes(results);

    // Operator intent first: pins win, and their ids are then off-limits to the
    // report (`applyTierOverrides` reports them as `skipped: "pinned"`).
    const pinsReader = options.readPinsFile;
    const pins = await loadTierPins(pinsFile(), pinsReader ? { readFile: pinsReader } : {});
    const pinned = applyTierPins(registry, pins);

    const policy =
      options.policy ?? resolveTierPolicy(process.env.DATASOURCE_TIER_POLICY, "downgrade-only");
    const overrideApplication = applyTierOverrides(registry, tierOverridesFromSummary(summary), {
      policy,
    });

    const applied: ProbeTierChange[] = [
      ...pinned.applied.map((entry) => ({ ...entry, source: "pin" as const })),
      ...overrideApplication.applied.map((entry) => ({ ...entry, source: "overrides" as const })),
    ];

    const tiers = tierRows(definitions, results, summary);
    const report: ProbeReportPayload = {
      generatedAt: new Date(now()).toISOString(),
      runner: REPORT_RUNNER,
      note: REPORT_NOTE,
      declaredTiers,
      probes: results,
      summary,
      tiers,
      interfaces: tiers.map((row) => ({ id: row.id, recommendedTier: row.recommendedTier })),
      tierDecisions: {
        policy,
        applied,
        suppressed: overrideApplication.suppressed,
        skipped: [...pinned.skipped, ...overrideApplication.skipped],
      },
      intervalMs,
      elapsedMs: Math.max(0, now() - startedAt),
    };

    if (writeReport) {
      try {
        await writeReport(report);
      } catch (error) {
        // The sweep itself succeeded; only the archive failed. Keep the tiers
        // (already applied in-process) and retry the write next interval.
        logger.error(
          { err: error, env: "DATASOURCE_PROBE_REPORT" },
          "datasource probe report write failed",
        );
      }
    }

    return report;
  }

  async function execute(): Promise<void> {
    const startedAt = now();
    try {
      const report = await (options.observe ? options.observe(runOnce) : runOnce());
      logger.info(
        {
          ranAt: report.generatedAt,
          endpoints: report.tiers.length,
          samples: report.probes.length,
          totals: report.summary.totals,
          policy: report.tierDecisions.policy,
          applied: report.tierDecisions.applied.length,
          suppressed: report.tierDecisions.suppressed.length,
          skipped: report.tierDecisions.skipped.length,
          elapsedMs: report.elapsedMs,
          nextRunInMs: intervalMs,
        },
        "datasource probe sweep finished",
      );
    } catch (error) {
      logger.error(
        {
          err: error,
          elapsedMs: Math.max(0, now() - startedAt),
          nextRunInMs: intervalMs,
        },
        "datasource probe sweep failed; the next interval will retry",
      );
    } finally {
      inFlight = false;
    }
  }

  function tick(): void {
    timer = undefined;
    if (!started) return;
    // Re-arm first so the cadence does not depend on how long a sweep takes;
    // an overlap is then skipped below instead of silently shifting the schedule.
    arm(intervalMs);
    if (inFlight) {
      logger.warn(
        { intervalMs, skippedAt: new Date(now()).toISOString() },
        "datasource probe scheduler skipped a tick: the previous sweep is still running",
      );
      return;
    }
    inFlight = true;
    // `execute` handles its own failures; this promise can never reject.
    void execute();
  }

  function stop(): void {
    if (!started) {
      clearTimer();
      return;
    }
    started = false;
    clearTimer();
    logger.info({ intervalMs, inFlight }, "datasource probe scheduler stopped");
  }

  return {
    intervalMs,
    initialDelayMs,
    get running() {
      return started;
    },
    start() {
      if (started) {
        logger.warn(
          { intervalMs },
          "datasource probe scheduler already started; keeping the timer",
        );
        return stop;
      }
      started = true;
      arm(initialDelayMs);
      logger.info(
        {
          intervalMs,
          initialDelayMs,
          firstRunAt: new Date(now() + initialDelayMs).toISOString(),
          endpoints: registry.size,
        },
        "datasource probe scheduler started",
      );
      return stop;
    },
    stop,
  };
}

/** Filesystem seam for `atomicReportWriter`; defaults to `node:fs/promises`. */
export interface ReportFileSystem {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  writeFile(path: string, data: string, encoding: "utf8"): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

const NODE_REPORT_FS: ReportFileSystem = {
  mkdir: (path, options) => mkdir(path, options),
  writeFile: (path, data, encoding) => writeFile(path, data, encoding),
  rename: (from, to) => rename(from, to),
};

export interface AtomicReportWriterOptions {
  /** Injectable filesystem (tests assert the tmp-file + rename sequence). */
  fs?: ReportFileSystem;
  /** Temp-file naming; defaults to `<target>.<pid>.<uuid>.tmp` in the same dir. */
  tempName?: (target: string) => string;
  /** Serialisation; defaults to pretty JSON with a trailing newline. */
  serialize?: (report: ProbeReportPayload) => string;
}

/**
 * Atomic JSON writer for `DATASOURCE_PROBE_REPORT`.
 *
 * Writes a sibling temp file and `rename`s it over the target: a reader (the
 * `GET /probes` route, which reads the file per request) either sees the old
 * report or the new one, never a half-written JSON document. The rename stays in
 * the same directory so it is an atomic metadata operation on both POSIX and
 * NTFS. Relative paths resolve against the repository root, like every other
 * datasource path.
 */
export function atomicReportWriter(
  targetPath: string,
  options: AtomicReportWriterOptions = {},
): ProbeReportWriter {
  const fileSystem = options.fs ?? NODE_REPORT_FS;
  const tempName =
    options.tempName ?? ((target: string) => `${target}.${process.pid}.${randomUUID()}.tmp`);
  const serialize =
    options.serialize ?? ((report: ProbeReportPayload) => `${JSON.stringify(report, null, 2)}\n`);

  return async (report) => {
    const target = resolveFromRepositoryRoot(targetPath);
    const temporary = tempName(target);
    await fileSystem.mkdir(dirname(target), { recursive: true });
    await fileSystem.writeFile(temporary, serialize(report), "utf8");
    await fileSystem.rename(temporary, target);
  };
}
