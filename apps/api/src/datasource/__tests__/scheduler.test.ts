import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type EndpointDefinitionInput,
  EndpointRegistry,
  type EndpointTier,
  loadTierOverrides,
  type ProbeResult,
  type ProbeStatus,
  summariseProbes,
} from "@epoch/datasource";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  atomicReportWriter,
  createProbeScheduler,
  type ProbeReportPayload,
  type ProbeSchedulerLogger,
} from "../scheduler";

/**
 * Offline tests for the in-process probe scheduler.
 *
 * The sweep itself is always injected (`runProbe`) and time is always faked
 * (`vi.useFakeTimers`), so nothing here waits 60 seconds or touches an upstream.
 * The report writer is either injected (recording the payload) or driven against
 * a temporary directory. Only one case stubs global `fetch`, and only to prove
 * that the *default* runner wires `probeAll` over the registry.
 */

interface LogLine {
  level: "info" | "warn" | "error";
  context: Record<string, unknown>;
  message: string;
}

function recordingLogger(): { logger: ProbeSchedulerLogger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const record =
    (level: LogLine["level"]) => (context: Record<string, unknown>, message: string) => {
      lines.push({ level, context, message });
    };
  return { logger: { info: record("info"), warn: record("warn"), error: record("error") }, lines };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const CLOCK = 1_766_000_000_000;

function probeSample(
  id: string,
  status: ProbeStatus,
  overrides: Partial<ProbeResult> = {},
): ProbeResult {
  return {
    id,
    status,
    latencyMs: status === "failed" ? 120 : 40,
    httpStatus: status === "failed" ? null : 200,
    schemaOk: status !== "failed",
    rows: status === "failed" ? 0 : 5,
    checkedAt: "2026-12-04T00:00:00.000Z",
    ...overrides,
  };
}

/** Minimal valid definitions: the sweep is injected, so nothing is ever fetched. */
function endpointDefinition(id: string, tier: EndpointTier): EndpointDefinitionInput {
  return {
    id,
    title: `Test ${id}`,
    category: "equity",
    provider: "eastmoney",
    sourceUrl: "https://example.test/probe",
    params: z.object({ symbol: z.string().min(1) }),
    sampleParams: { symbol: "600519.SH" },
    response: z.object({ bars: z.array(z.object({ close: z.number() })) }),
    rateLimitClass: "none",
    cacheTtlSec: 0,
    authRequired: false,
    tier,
    buildRequest: (params) => ({
      url: `https://example.test/${id}?symbol=${encodeURIComponent(String(params.symbol))}`,
    }),
  };
}

function registryWith(...tiers: Array<[string, EndpointTier]>): EndpointRegistry {
  return new EndpointRegistry(tiers.map(([id, tier]) => endpointDefinition(id, tier)));
}

function sampleReport(overrides: Partial<ProbeReportPayload> = {}): ProbeReportPayload {
  const probes = [probeSample("test.equity.alpha", "ok")];
  return {
    generatedAt: "2026-12-04T00:00:00.000Z",
    runner: "apps/api/src/datasource/scheduler.ts",
    note: "fixture",
    declaredTiers: { "test.equity.alpha": "certified" },
    probes,
    summary: summariseProbes(probes),
    tiers: [
      {
        id: "test.equity.alpha",
        title: "Test test.equity.alpha",
        declaredTier: "certified",
        recommendedTier: "certified",
        status: "ok",
        latencyMs: 40,
        httpStatus: 200,
        rows: 5,
        schemaOk: true,
      },
    ],
    interfaces: [{ id: "test.equity.alpha", recommendedTier: "certified" }],
    tierDecisions: { policy: "downgrade-only", applied: [], suppressed: [], skipped: [] },
    intervalMs: 3_600_000,
    elapsedMs: 12,
    ...overrides,
  };
}

let workdir: string;

/** Offline pin reader: no pin file, so the sweep applies no pins. */
const NO_PINS_FILE = async (): Promise<string> => {
  throw new Error("ENOENT: this test has no tier pins file");
};

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "epoch-probe-scheduler-"));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.DATASOURCE_TIER_POLICY;
  rmSync(workdir, { recursive: true, force: true });
});

describe("createProbeScheduler", () => {
  it("rejects an invalid interval instead of arming a busy loop", () => {
    const { logger } = recordingLogger();
    expect(() => createProbeScheduler({ intervalMs: 0, logger })).toThrow(RangeError);
    expect(() => createProbeScheduler({ intervalMs: -1, logger })).toThrow(RangeError);
    expect(() => createProbeScheduler({ intervalMs: Number.NaN, logger })).toThrow(RangeError);
    expect(() => createProbeScheduler({ intervalMs: 1, initialDelayMs: -1, logger })).toThrow(
      RangeError,
    );
  });

  it("waits the 60s default initial delay, then sweeps every interval", async () => {
    const runs: string[][] = [];
    const scheduler = createProbeScheduler({
      intervalMs: 3_600_000,
      runProbe: async (definitions) => {
        runs.push(definitions.map((definition) => definition.id));
        return definitions.map((definition) => probeSample(definition.id, "ok"));
      },
      logger: recordingLogger().logger,
      registry: registryWith(["test.equity.alpha", "probation"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    expect(scheduler.running).toBe(true);
    expect(runs).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(runs).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toHaveLength(1);
    // The sweep is the registry's whitelist, not an arbitrary list.
    expect(runs[0]).toEqual(["test.equity.alpha"]);

    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(runs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toHaveLength(2);

    stop();
    expect(scheduler.running).toBe(false);
  });

  it("clears the timer on stop: no further sweeps and no pending timers", async () => {
    let calls = 0;
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1_000,
      runProbe: async () => {
        calls += 1;
        return [probeSample("test.equity.alpha", "ok")];
      },
      logger: recordingLogger().logger,
      registry: registryWith(["test.equity.alpha", "certified"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);

    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);

    // Stopping twice is a no-op, not an error: shutdown paths can be racy.
    stop();
    expect(scheduler.running).toBe(false);
  });

  it("skips a tick while the previous sweep is still in flight and logs a warning", async () => {
    const pending = deferred<ProbeResult[]>();
    let calls = 0;
    const { logger, lines } = recordingLogger();
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1_000,
      runProbe: () => {
        calls += 1;
        return calls === 1
          ? pending.promise
          : Promise.resolve([probeSample("test.equity.alpha", "ok")]);
      },
      logger,
      registry: registryWith(["test.equity.alpha", "certified"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);

    // The next tick lands while sweep #1 is unresolved: skipped, not queued.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);
    expect(
      lines.some((line) => line.level === "warn" && line.message.includes("still running")),
    ).toBe(true);

    pending.resolve([probeSample("test.equity.alpha", "ok")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    stop();
  });

  it("survives a failing sweep: logs the error and retries on the next interval", async () => {
    let calls = 0;
    const { logger, lines } = recordingLogger();
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1_000,
      runProbe: async () => {
        calls += 1;
        if (calls === 1) throw new Error("upstream exploded");
        return [probeSample("test.equity.alpha", "ok")];
      },
      logger,
      registry: registryWith(["test.equity.alpha", "certified"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);
    const failure = lines.find((line) => line.level === "error");
    expect(failure?.message).toContain("sweep failed");
    expect(scheduler.running).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    expect(lines.filter((line) => line.level === "error")).toHaveLength(1);
    stop();
  });

  it("keeps cycling when the report writer fails (tiers are already applied)", async () => {
    let writes = 0;
    const { logger, lines } = recordingLogger();
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1_000,
      runProbe: async () => [probeSample("test.equity.alpha", "ok")],
      writeReport: async () => {
        writes += 1;
        throw new Error("disk full");
      },
      logger,
      registry: registryWith(["test.equity.alpha", "certified"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).toBe(1);
    expect(lines.some((line) => line.message.includes("report write failed"))).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).toBe(2);
    stop();
  });

  it("applies pins first, then policy-gated overrides, and records the decisions", async () => {
    const pinsPath = join(workdir, "tier-pins.json");
    const pinFile = JSON.stringify({
      pins: [{ id: "test.equity.gamma", tier: "probation", reason: "manual" }],
    });
    const registry = registryWith(
      ["test.equity.alpha", "probation"],
      ["test.equity.beta", "certified"],
      ["test.equity.gamma", "certified"],
    );
    const samples = [
      probeSample("test.equity.alpha", "ok"),
      probeSample("test.equity.beta", "failed"),
      probeSample("test.equity.gamma", "ok"),
    ];
    const reports: ProbeReportPayload[] = [];
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1,
      runProbe: async () => samples,
      writeReport: async (report) => {
        reports.push(report);
      },
      logger: recordingLogger().logger,
      registry,
      pinsPath,
      readPinsFile: async (path) => {
        // The configured path reaches the loader unchanged (absolute here).
        expect(path).toBe(pinsPath);
        return pinFile;
      },
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(reports).toHaveLength(1);
    const report = reports[0] as ProbeReportPayload;

    // Default policy is downgrade-only: the alpha promotion is withheld, the
    // beta demotion lands, and the pinned gamma id is off-limits to the report.
    expect(report.tierDecisions.policy).toBe("downgrade-only");
    expect(registry.get("test.equity.alpha")?.tier).toBe("probation");
    expect(registry.get("test.equity.beta")?.tier).toBe("blocked");
    expect(registry.get("test.equity.gamma")?.tier).toBe("probation");
    expect(registry.isPinned("test.equity.gamma")).toBe(true);
    expect(report.tierDecisions.applied).toEqual([
      {
        id: "test.equity.gamma",
        from: "certified",
        to: "probation",
        reason: "manual",
        source: "pin",
      },
      { id: "test.equity.beta", from: "certified", to: "blocked", source: "overrides" },
    ]);
    expect(report.tierDecisions.suppressed).toEqual([
      {
        id: "test.equity.alpha",
        from: "probation",
        to: "certified",
        reason: "would-upgrade",
      },
    ]);
    expect(report.tierDecisions.skipped).toEqual([{ id: "test.equity.gamma", reason: "pinned" }]);
    // `declaredTier` is the pre-run snapshot, not the tier the run wrote.
    expect(report.declaredTiers).toEqual({
      "test.equity.alpha": "probation",
      "test.equity.beta": "certified",
      "test.equity.gamma": "certified",
    });
    expect(report.tiers.find((row) => row.id === "test.equity.beta")).toMatchObject({
      declaredTier: "certified",
      recommendedTier: "blocked",
      status: "failed",
    });
  });

  it("follows DATASOURCE_TIER_POLICY when it is set", async () => {
    process.env.DATASOURCE_TIER_POLICY = "all";
    const registry = registryWith(["test.equity.alpha", "probation"]);
    const reports: ProbeReportPayload[] = [];
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1,
      runProbe: async () => [probeSample("test.equity.alpha", "ok")],
      writeReport: async (report) => {
        reports.push(report);
      },
      logger: recordingLogger().logger,
      registry,
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    stop();

    expect(reports[0]?.tierDecisions.policy).toBe("all");
    expect(registry.get("test.equity.alpha")?.tier).toBe("certified");
    expect(reports[0]?.tierDecisions.applied).toEqual([
      { id: "test.equity.alpha", from: "probation", to: "certified", source: "overrides" },
    ]);
  });

  it("builds a report compatible with the probe CLI and the tier-override loader", async () => {
    const reports: ProbeReportPayload[] = [];
    const scheduler = createProbeScheduler({
      intervalMs: 3_600_000,
      initialDelayMs: 1,
      runProbe: async () => [probeSample("test.equity.alpha", "degraded", { latencyMs: 2_100 })],
      writeReport: async (report) => {
        reports.push(report);
      },
      logger: recordingLogger().logger,
      registry: registryWith(["test.equity.alpha", "certified"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    stop();

    const report = reports[0] as ProbeReportPayload;
    expect(report.generatedAt).toBe(new Date(CLOCK).toISOString());
    expect(report.intervalMs).toBe(3_600_000);
    expect(report.elapsedMs).toBe(0);
    // CLI-compatible top-level keys (the pieces loadTierOverrides/GET /probes read).
    expect(report.probes).toEqual([
      probeSample("test.equity.alpha", "degraded", { latencyMs: 2_100 }),
    ]);
    expect(report.summary.rows.map((row) => row.id)).toEqual(["test.equity.alpha"]);
    expect(report.summary.totals).toMatchObject({ endpoints: 1, samples: 1, degraded: 1 });
    expect(report.tiers).toEqual([
      {
        id: "test.equity.alpha",
        title: "Test test.equity.alpha",
        declaredTier: "certified",
        recommendedTier: "probation",
        status: "degraded",
        latencyMs: 2_100,
        httpStatus: 200,
        rows: 5,
        schemaOk: true,
      },
    ]);
    expect(report.interfaces).toEqual([{ id: "test.equity.alpha", recommendedTier: "probation" }]);
  });

  it("sweeps through the default runner (probeAll over the registry) with a stubbed fetch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ bars: [{ close: 1_500.1 }] }),
        text: async () => JSON.stringify({ bars: [{ close: 1_500.1 }] }),
      })),
    );
    const reports: ProbeReportPayload[] = [];
    const scheduler = createProbeScheduler({
      intervalMs: 1_000,
      initialDelayMs: 1,
      writeReport: async (report) => {
        reports.push(report);
      },
      logger: recordingLogger().logger,
      registry: registryWith(["test.equity.alpha", "certified"]),
      pinsPath: join(workdir, "pins.json"),
      readPinsFile: NO_PINS_FILE,
      now: () => CLOCK,
    });

    const stop = scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    stop();

    expect(reports).toHaveLength(1);
    expect(reports[0]?.probes).toHaveLength(1);
    expect(reports[0]?.probes[0]).toMatchObject({ id: "test.equity.alpha", status: "ok" });
    expect(reports[0]?.probes[0]).not.toHaveProperty("error");
  });
});

describe("atomicReportWriter", () => {
  it("writes JSON through a temp file and rename, leaving no temp file behind", async () => {
    const target = join(workdir, "nested", "probe-report.json");
    const writer = atomicReportWriter(target);
    const report = sampleReport();

    await writer(report);

    const raw = await readFile(target, "utf8");
    const parsed = JSON.parse(raw) as ProbeReportPayload;
    expect(parsed.probes).toEqual(report.probes);
    expect(parsed.generatedAt).toBe(report.generatedAt);
    expect(raw.endsWith("\n")).toBe(true);
    // Temp file lives next to the target and is renamed away, so the directory
    // holds exactly the report (a crash before the rename leaves the old one).
    expect(readdirSync(dirname(target))).toEqual(["probe-report.json"]);

    // The written report is readable by the startup tier-override loader.
    expect(await loadTierOverrides(target)).toEqual([
      { id: "test.equity.alpha", recommendedTier: "certified" },
    ]);
  });

  it("replaces a stale report in one rename instead of truncating it in place", async () => {
    const target = join(workdir, "probe-report.json");
    writeFileSync(target, JSON.stringify({ stale: true }), "utf8");
    const writer = atomicReportWriter(target);

    await writer(sampleReport());

    expect(JSON.parse(await readFile(target, "utf8"))).toMatchObject({
      runner: "apps/api/src/datasource/scheduler.ts",
    });
  });

  it("writes the temp file in the target directory and renames it over the target", async () => {
    const target = join(workdir, "reports", "probe-report.json");
    const operations: string[] = [];
    const files = new Set<string>();
    const writer = atomicReportWriter(target, {
      fs: {
        mkdir: async (path) => {
          operations.push(`mkdir:${path}`);
        },
        writeFile: async (path, data) => {
          // The target is never opened for writing: readers can only ever see
          // the old file or the complete new one.
          expect(path).not.toBe(target);
          expect(path.endsWith(".tmp")).toBe(true);
          expect(data.startsWith("{\n")).toBe(true);
          operations.push(`write:${basename(path)}`);
          files.add(path);
        },
        rename: async (from, to) => {
          operations.push(`rename:${basename(from)}->${basename(to)}`);
          expect(files.has(from)).toBe(true);
          files.delete(from);
          files.add(to);
        },
      },
      tempName: (resolved) => `${resolved}.tmp`,
    });

    await writer(sampleReport());

    expect(operations).toEqual([
      `mkdir:${dirname(target)}`,
      `write:${basename(target)}.tmp`,
      `rename:${basename(target)}.tmp->${basename(target)}`,
    ]);
    expect([...files]).toEqual([target]);
  });

  it("rejects when the atomic rename fails (scheduler logs it and retries)", async () => {
    const target = join(workdir, "probe-report.json");
    const writer = atomicReportWriter(target, {
      fs: {
        mkdir: async () => undefined,
        writeFile: async () => undefined,
        rename: async () => {
          throw new Error("rename failed");
        },
      },
      tempName: (resolved) => `${resolved}.tmp`,
    });

    await expect(writer(sampleReport())).rejects.toThrow("rename failed");
  });
});
