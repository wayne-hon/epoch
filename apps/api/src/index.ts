import { createAuth } from "@epoch/auth";
import { liveSession } from "@epoch/core";
import {
  applyTierOverrides,
  applyTierPins,
  endpointRegistry,
  loadTierOverrides,
  loadTierPins,
  resolveTierPolicy,
} from "@epoch/datasource";
import {
  appendAudit,
  createDatabase,
  createSnapshot,
  loadRootEnv,
  resolveUniverse,
  seedIfEmpty,
} from "@epoch/db";
import { serve } from "@hono/node-server";
import { createAgentProvider } from "./agent/provider";
import { AgentService } from "./agent/service";
import { createApp } from "./app";
import { startFeedScheduler } from "./automations/feeds";
import { startAutomationScheduler } from "./automations/service";
import { registerSystemJob } from "./automations/system";
import { marketData } from "./datasource/client";
import { atomicReportWriter, createProbeScheduler } from "./datasource/scheduler";
import {
  createSnapshotScheduler,
  DEFAULT_SNAPSHOT_AT,
  DEFAULT_SNAPSHOT_TIMEZONE,
  parseSnapshotAt,
} from "./datasource/snapshot-scheduler";
import { getEnv } from "./env";
import { createJobsScheduler, setJobsScheduler } from "./jobs/scheduler";
import { TtlCache } from "./lib/cache";
import { resolveDatabaseUrl } from "./lib/database-url";
import { createLogger } from "./lib/logger";
import { loadPersistedVendorPriority } from "./routes/datasource-console";
import { startAuctionBookSampler } from "./services/auction-book-sampler";
import { getOverview, getSummaries } from "./services/market";
import { getMarketMap } from "./services/market-map";

loadRootEnv();
const env = getEnv();
const logger = createLogger({
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV !== "production",
});

/**
 * Probe results and human pins can override the tiers declared in code, so an
 * interface that starts failing is demoted without a deploy. Both are opt-in:
 * a stale report silently changing behaviour would be worse than doing nothing.
 *
 * Order matters: pins win over the report. The default policy is
 * `downgrade-only`, so a probe run can never quietly un-block a source that was
 * pinned or demoted for a good reason.
 */
if (process.env.DATASOURCE_APPLY_TIERS === "1") {
  const pinsPath = process.env.DATASOURCE_TIER_PINS ?? "config/tier-pins.json";
  const reportPath = process.env.DATASOURCE_PROBE_REPORT ?? "docs/data/probe-report.json";
  const policy = resolveTierPolicy(process.env.DATASOURCE_TIER_POLICY, "downgrade-only");

  const pins = await loadTierPins(pinsPath);
  const pinned = applyTierPins(endpointRegistry, pins);
  const overrides = await loadTierOverrides(reportPath);
  const applied = applyTierOverrides(endpointRegistry, overrides, { policy });

  logger.info(
    {
      policy,
      pinsApplied: pinned.applied.length,
      overridesApplied: applied.applied.length,
      overridesSuppressed: applied.suppressed.length,
      skipped: applied.skipped.length,
      pinsPath,
      reportPath,
    },
    "datasource tiers applied",
  );
}

const database = await createDatabase({
  url: resolveDatabaseUrl(env.DATABASE_URL),
  migrate: env.RUN_MIGRATIONS,
  traceFeeds: true,
  traceWarning: () => logger.warn("Feed trace write failed"),
});
logger.info({ database: database.describe() }, "database ready");

// 竞价盘口采样器：09:15–09:25 / 14:57–15:00 每 30s 抓一次五档（关注列表 +
// AUCTION_BOOK_SYMBOLS），把「未匹配余量」留痕；逐笔只有匹配量，未匹配量只能
// 实时采，历史从采样器上线后累积。
const observeJob = (definition: Parameters<typeof registerSystemJob>[1]) =>
  registerSystemJob(database.db, definition, (error) =>
    logger.warn({ error, job: definition.id }, "Job ledger unavailable"),
  );
const stopAuctionBookSampler = startAuctionBookSampler({
  observe: observeJob({
    id: "auction.book",
    seconds: 5,
    title: "竞价盘口采样",
    description: "关注标的五档盘口与未匹配余量",
    at: "09:15–09:25 · 14:57–15:00",
    enabled: true,
  }),
  db: database.db,
  logger,
  symbols: (process.env.AUCTION_BOOK_SYMBOLS ?? "").split(","),
});
process.on("SIGTERM", () => stopAuctionBookSampler());
process.on("SIGINT", () => stopAuctionBookSampler());

// 数据源控制台写入的厂商优先级：重启后在这里恢复，早于任何能力解析。
const restoredVendorPriority = await loadPersistedVendorPriority(database.db);
if (restoredVendorPriority.length > 0) {
  logger.info({ vendorPriority: restoredVendorPriority }, "vendor priority restored");
}
if (env.AUTO_SEED) {
  const seeded = await seedIfEmpty(database.db, {
    log: (line) => logger.info(line),
  });
  if (seeded) logger.info("seeded the demo universe");
}

const auth = createAuth({
  db: database.db,
  secret: env.authSecret,
  baseUrl: env.authUrl,
  trustedOrigins: env.trustedOrigins,
});

const cache = new TtlCache();

const agentProvider = createAgentProvider(env);
const agent = new AgentService({
  db: database.db,
  cache,
  logger,
  provider: agentProvider,
  maxTurns: env.AGENT_MAX_TURNS,
  autoCompact: env.AGENT_AUTO_COMPACT,
  defaultMarket: env.AGENT_DEFAULT_MARKET,
  tokenBudget: env.AGENT_TOKEN_BUDGET,
});
logger.info(
  { provider: agentProvider.kind, model: agentProvider.model.id },
  agentProvider.kind === "mock"
    ? "agent using deterministic demo provider"
    : "agent provider ready",
);

const stopFeeds = startFeedScheduler(
  database.db,
  () => logger.warn("Feed scheduler unavailable"),
  observeJob({
    id: "feeds.clock",
    title: "数据订阅检查",
    description: "核对已订阅的厂商发布时刻；检查不代表已请求数据",
    enabled: process.env.JOBS_ENABLED !== "0",
    aggregate: true,
    at: "30s",
    seconds: 30,
  }),
);
const observeAutomation = observeJob({
  id: "agent.clock",
  title: "Agent 触发检查",
  description: "检查定时、条件及竞价依赖，不代表模型执行成功",
  enabled: process.env.AUTOMATIONS_ENABLED !== "0",
  aggregate: true,
  at: "30s",
  seconds: 30,
});
const stopAutomationScheduler =
  process.env.AUTOMATIONS_ENABLED === "0"
    ? null
    : startAutomationScheduler({
        observe: observeAutomation,
        db: database.db,
        cache,
        agent,
        logger,
      });
if (stopAutomationScheduler === null) {
  logger.info({}, "agent automation scheduler disabled (AUTOMATIONS_ENABLED=0)");
}

const app = createApp({
  db: database.db,
  cache,
  auth,
  agent,
  config: {
    // Registry evidence must name the exact engine build: BUILD_ID (CI build
    // number / git sha) when injected, else APP_VERSION, else the manifest
    // version. `AppConfig.version` also feeds the OpenAPI document version.
    version: env.codeVersion,
    apiUrl: env.API_URL,
    webOrigin: env.WEB_ORIGIN,
    trustedOrigins: env.trustedOrigins,
  },
  logger,
});
logger.info(
  { codeVersion: env.codeVersion, buildId: env.BUILD_ID ?? null, appVersion: env.APP_VERSION },
  "code version resolved",
);

const server = serve({ fetch: app.fetch, port: env.API_PORT, hostname: "0.0.0.0" }, (info) => {
  logger.info({ port: info.port, docs: `${env.API_URL}/docs` }, "epoch api listening");
});

/**
 * Warm the dashboard caches right after the port opens.
 *
 * With the full-market store the first dashboard request has real work to do
 * (5.2k instrument summaries + the vendor index chain, which the host governor
 * serialises). Doing it here keeps the first paint warm without delaying
 * `listen`; a failure is logged and retried by the next request, never fatal.
 */
void (async () => {
  try {
    await getSummaries(database.db, cache, "cn");
    if (!liveSession().live) return;
    await Promise.allSettled([
      getOverview(database.db, cache, "cn"),
      getMarketMap(database.db, cache, { universe: "cn", client: marketData }),
    ]);
    // The first HTTP request to a route also pays one-time module/schema init
    // (~2s on this app), which the direct service calls above do not cover. Issue
    // the hot routes internally so a user's first paint does not.
    const hotRoutes = [
      "/api/v1/market/overview",
      "/api/v1/market/map?universe=cn&weight=marketCap&limit=300",
      "/api/v1/instruments/600519.SH",
      "/api/v1/instruments/600519.SH/profile",
    ];
    await Promise.allSettled(hotRoutes.map((route) => app.request(route)));
    logger.info({ routes: hotRoutes.length }, "route warmup done");
    logger.info({}, "dashboard caches warmed");
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "dashboard cache warmup failed",
    );
  }
})();

/**
 * Keep the stored-summary cache warm.
 *
 * A cold summary read costs ~0.7–2.7s on a 5.2k-instrument store (6.2M daily
 * bars), and it is pure DB work — no vendor quota. Refreshing it every 20s means
 * the dashboard never pays that cost on a user's first paint, while the TTL
 * still bounds staleness after a daily ingest.
 */
const SUMMARY_REFRESH_MS = 20_000;
function warmCache(id: string, title: string, ms: number, work: () => Promise<unknown>) {
  const observe = observeJob({
    id,
    title,
    description: "交易时段缓存维护 · 午休及收盘暂停",
    at: `${ms / 1000}s`,
    enabled: true,
    aggregate: true,
    seconds: ms / 1000,
  });
  let busy = false;
  return setInterval(() => {
    if (busy || !liveSession().live) return;
    busy = true;
    void observe(work)
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 5000);
}
const summaryRefresh = warmCache("cache.summary", "行情摘要预热", SUMMARY_REFRESH_MS, () =>
  getSummaries(database.db, cache, "cn"),
);
summaryRefresh.unref?.();

/**
 * Keep the whole-market map warm only in a live session.
 * The BY market snapshot is shared across page requests and this warmer.
 */
const MAP_REFRESH_MS = 30_000;
const mapRefresh = warmCache("cache.map", "市场地图预热", MAP_REFRESH_MS, () =>
  getMarketMap(database.db, cache, { universe: "cn", client: marketData }),
);
mapRefresh.unref?.();

/**
 * In-process probe scheduler: the "daily check-up" without a human curl.
 *
 * Off by default (`DATASOURCE_PROBE_INTERVAL_MIN=0`): a deployment that wants
 * automatic sweeps opts in, and the first sweep is delayed
 * (`DATASOURCE_PROBE_INITIAL_DELAY_SEC`, default 60s) so a crash-looping API
 * cannot hammer public upstreams. It runs the same pipeline as the admin route
 * (`POST /api/v1/datasource/probes/run`) and additionally archives each sweep to
 * `DATASOURCE_PROBE_REPORT` with an atomic temp-file + rename write.
 *
 * With both triggers enabled, each holds its own in-process in-flight flag, so
 * the cron path and the scheduler can overlap in principle; pick one trigger
 * per deployment (see docs/operations/probe-operations.md §八).
 */
function schedulerNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

let stopProbeScheduler: (() => void) | null = null;
const probeIntervalMinutes = schedulerNumber("DATASOURCE_PROBE_INTERVAL_MIN", 0);
const probeInitialDelaySec = schedulerNumber("DATASOURCE_PROBE_INITIAL_DELAY_SEC", 60);
const observeProbe = observeJob({
  id: "source.probes",
  title: "数据源巡检",
  description: "探测接口可用性并更新分级",
  at: probeIntervalMinutes > 0 ? `${probeIntervalMinutes} min` : "—",
  enabled: probeIntervalMinutes > 0,
});
if (probeIntervalMinutes > 0) {
  const probeReportPath =
    process.env.DATASOURCE_PROBE_REPORT?.trim() || "docs/data/probe-report.json";
  stopProbeScheduler = createProbeScheduler({
    observe: observeProbe,
    intervalMs: probeIntervalMinutes * 60_000,
    initialDelayMs: probeInitialDelaySec * 1_000,
    writeReport: atomicReportWriter(probeReportPath),
    logger,
  }).start();
  logger.info(
    {
      intervalMin: probeIntervalMinutes,
      initialDelaySec: probeInitialDelaySec,
      reportPath: probeReportPath,
    },
    "datasource probe scheduler enabled",
  );
} else {
  logger.info(
    {},
    "datasource probe scheduler disabled (DATASOURCE_PROBE_INTERVAL_MIN=0); POST /api/v1/datasource/probes/run remains the trigger",
  );
}

/**
 * Daily PIT snapshot scheduler: freeze the stored coverage once per day after
 * the A-share close, so an as-of validation does not depend on someone
 * remembering to call `POST /api/v1/research/snapshots`.
 *
 * Off by default (`SNAPSHOT_SCHEDULE=0`). The cut-off is wall-clock time in
 * `Asia/Shanghai` (`SNAPSHOT_AT`, default `15:45`): 15:00 is the close, and the
 * extra 45 minutes leave room for the daily ingest to land before the universe
 * and `barCount` are frozen. It is independent of the probe scheduler above —
 * separate module, separate flag, separate timer.
 */
const SNAPSHOT_CHECK_INTERVAL_MS = 10 * 60_000;

function envEnabled(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

async function runScheduledSnapshot(asOf: string) {
  // Mirror the HTTP route: no explicit symbols means "the whole stored cn
  // equity universe", resolved from the same repository rather than a copy.
  const { entries, unknown } = await resolveUniverse(database.db);
  if (unknown.length > 0) {
    throw new Error(`Unknown instruments for snapshot: ${unknown.join(", ")}`);
  }
  if (entries.length === 0) {
    throw new Error(
      "No cn equity instruments in the store; ingest instruments before freezing a snapshot",
    );
  }

  const { snapshot, created } = await createSnapshot(database.db, {
    asOf,
    symbols: entries.map((entry) => entry.symbol),
    note: `daily snapshot scheduler (SNAPSHOT_SCHEDULE=1, at ${snapshotTargetHourLocal} ${DEFAULT_SNAPSHOT_TIMEZONE})`,
  });

  // Same audit record the HTTP route writes, so the ledger shows automated
  // registrations too (created or deduplicated — every attempt is an event).
  await appendAudit(database.db, {
    actorId: null,
    action: "data.snapshot.create",
    entity: "data_snapshots",
    entityId: snapshot.id,
    payload: {
      asOf: snapshot.asOf,
      universeHash: snapshot.universeHash,
      symbolsCount: snapshot.symbolsCount,
      barCount: snapshot.barCount,
      created,
      trigger: "scheduler",
    },
  });

  return {
    asOf: snapshot.asOf,
    created,
    symbolsCount: snapshot.symbolsCount,
    barCount: snapshot.barCount,
    universeHash: snapshot.universeHash,
  };
}

const snapshotAtRaw = process.env.SNAPSHOT_AT?.trim() || DEFAULT_SNAPSHOT_AT;
const snapshotAtMinutes = parseSnapshotAt(snapshotAtRaw);
const snapshotTargetHourLocal = snapshotAtMinutes === null ? DEFAULT_SNAPSHOT_AT : snapshotAtRaw;
if (snapshotAtMinutes === null) {
  logger.warn(
    { SNAPSHOT_AT: snapshotAtRaw, fallback: DEFAULT_SNAPSHOT_AT },
    "invalid SNAPSHOT_AT (expected HH:MM); falling back to the default cut-off",
  );
}

let stopSnapshotScheduler: (() => void) | null = null;
const snapshotEnabled = envEnabled("SNAPSHOT_SCHEDULE");
const observeSnapshot = observeJob({
  id: "pit.freeze",
  title: "定时冻结数据截面",
  description: "独立 PIT 快照计划",
  at: snapshotTargetHourLocal,
  enabled: snapshotEnabled,
});
if (snapshotEnabled) {
  stopSnapshotScheduler = createSnapshotScheduler({
    checkIntervalMs: SNAPSHOT_CHECK_INTERVAL_MS,
    targetHourLocal: snapshotAtMinutes === null ? DEFAULT_SNAPSHOT_AT : snapshotTargetHourLocal,
    runSnapshot: (date) => observeSnapshot(() => runScheduledSnapshot(date), date),
    logger,
  }).start();
  logger.info(
    {
      targetLocal: snapshotTargetHourLocal,
      timezone: DEFAULT_SNAPSHOT_TIMEZONE,
      checkIntervalMin: SNAPSHOT_CHECK_INTERVAL_MS / 60_000,
    },
    "daily snapshot scheduler enabled",
  );
} else {
  logger.info(
    {},
    "daily snapshot scheduler disabled (SNAPSHOT_SCHEDULE=0); use pnpm db:snapshot for a manual registration",
  );
}

/**
 * 数据面调度（jobs）：收盘后按序跑「日线增量 → 股本反推 → 读模型重建 → 快照」。
 *
 * 与上面的 probe/snapshot 调度器不同，这一层按**数据依赖顺序**串行执行，账本落
 * `job_runs`/`job_state`，控制面只读（`GET /api/v1/jobs`）+ 手动触发
 * （`POST /api/v1/jobs/{jobId}/run`，后台执行、立即返回 runId）。
 *
 * `JOBS_ENABLED=0` 关掉自动调度（手动触发仍可用）；默认开启，因为数据新鲜度
 * 是这个产品的基本契约，忘记跑一天比多跑一次代价大得多（所有脚本都幂等）。
 */
const jobsScheduler = createJobsScheduler({
  db: database.db,
  enabled: process.env.JOBS_ENABLED !== "0",
  log: (line) => logger.info(line),
});
setJobsScheduler(jobsScheduler);
if (process.env.JOBS_ENABLED !== "0") {
  jobsScheduler.start();
} else {
  logger.info(
    {},
    "jobs scheduler disabled (JOBS_ENABLED=0); POST /api/v1/jobs/{jobId}/run remains the trigger",
  );
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");
  // Stop arming sweeps and snapshots first; an in-flight run finishes on its
  // own and the `process.exit` below bounds the wait.
  clearInterval(summaryRefresh);
  clearInterval(mapRefresh);
  stopProbeScheduler?.();
  stopSnapshotScheduler?.();
  stopFeeds();
  stopAutomationScheduler?.();
  jobsScheduler.stop();
  server.close();
  await database.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
