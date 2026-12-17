import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Db, finishJobRun, hasRunningJob, startJobRun } from "@epoch/db";
import { sql } from "drizzle-orm";
import type { JobDefinition, JobExecutionContext, JobOutcomeStatus } from "./types";

const OUTPUT_TAIL_LIMIT = 8_000;
const SHANGHAI = "Asia/Shanghai";

/** Walk up from the caller to the workspace root (pnpm-workspace.yaml marker). */
export function resolveRepoRoot(start = process.cwd()): string {
  let current = resolve(start);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(start);
}

function pnpmBinary(): string {
  const configured = process.env.JOBS_PNPM_BIN;
  if (configured !== undefined && configured.length > 0) return configured;
  return process.platform === "win32" ? "pnpm.cmd" : "pnpm";
}

export function formatDataDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SHANGHAI,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** Newest daily bar in the warehouse — the honest "as of" for the whole desk. */
export async function newestCandleDate(db: Db): Promise<string | null> {
  const rows = await db.all<unknown[]>(sql`
    SELECT MAX(c.ts) AS newest
    FROM candles c
    JOIN instruments i ON i.id = c.instrument_id
    WHERE c.interval = '1d' AND i.market = 'cn' AND i.asset_class IN ('equity', 'index')
  `);
  const newest = Number(rows[0]?.[0]);
  if (!Number.isFinite(newest) || newest <= 0) return null;
  return formatDataDate(new Date(newest));
}

export function auctionDataDate(
  output: string,
  session: NonNullable<JobDefinition["auctionSession"]>,
  target: string,
) {
  // The capture script prints one bounded, per-run receipt after all writes. Never
  // borrow another run's rows, or infer success from yesterday's daily candles.
  const line = output.split(/\r?\n/).findLast((s) => s.startsWith("[auction:receipt] "));
  if (!line) return null;
  try {
    const data = JSON.parse(line.slice("[auction:receipt] ".length));
    const valid = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
    if (
      data.date !== target ||
      (session !== "close" && !valid(data.open)) ||
      (session !== "open" && !valid(data.close))
    )
      return null;
    return target;
  } catch {
    return null;
  }
}

function summarizeOutput(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const jsonLine = [...lines].reverse().find((line) => line.startsWith("{") && line.endsWith("}"));
  if (jsonLine !== undefined) {
    try {
      const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
      const parts = Object.entries(parsed)
        .filter(
          ([key, value]) =>
            key !== "failures" && (typeof value === "number" || typeof value === "string"),
        )
        .slice(0, 8)
        .map(([key, value]) => `${key}=${String(value)}`);
      if (parts.length > 0) return parts.join(" ");
    } catch {
      // Fall through to the last line.
    }
  }
  const last = lines.at(-1) ?? null;
  return last === null ? null : last.slice(0, 500);
}

export interface RunResult {
  runId: string;
  jobId: string;
  status: JobOutcomeStatus;
  durationMs: number | null;
  dataDate: string | null;
  summary: string | null;
  error: string | null;
  outputTail: string | null;
}

/**
 * Execute one job attempt.
 *
 * Single-flight: a second attempt for the same job while one is `running` returns
 * `skipped` instead of queueing — a manual trigger must never stack two ingests
 * on the same warehouse.
 */
export async function runJob(
  db: Db,
  definition: JobDefinition,
  trigger: JobExecutionContext["trigger"],
  options: { repoRoot?: string; log?: (line: string) => void; runId?: string } = {},
): Promise<RunResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  if (await hasRunningJob(db, definition.id)) {
    return {
      runId: "",
      jobId: definition.id,
      status: "skipped",
      durationMs: null,
      dataDate: definition.auctionSession ? null : await newestCandleDate(db),
      summary: "another attempt is still running",
      error: null,
      outputTail: null,
    };
  }

  const runId = options.runId ?? randomUUID();
  const startedAt = Date.now();
  const target = formatDataDate(new Date(startedAt));
  await startJobRun(db, {
    id: runId,
    jobId: definition.id,
    trigger,
    startedAt,
    dataDate: definition.auctionSession ? null : await newestCandleDate(db),
  });
  log(`[jobs] start ${definition.id} (${trigger}) run=${runId}`);

  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const args = ["--filter", "@epoch/db", definition.script];
  if (definition.args !== undefined && definition.args.length > 0) {
    args.push("--", ...definition.args);
  }

  const child = spawn(pnpmBinary(), args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...definition.env,
      EPOCH_JOB_RUN_ID: runId,
      ...(definition.auctionSession && { EPOCH_AUCTION_TARGET: target }),
    },
    shell: process.platform === "win32",
    windowsHide: true,
  });

  let tail = "";
  const append = (chunk: Buffer | string) => {
    tail = (tail + String(chunk)).slice(-OUTPUT_TAIL_LIMIT);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // pnpm is a wrapper process: kill the tree so the real script dies too.
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
    } else {
      child.kill("SIGTERM");
    }
  }, definition.timeoutMs);
  timer.unref?.();

  const exitCode = await new Promise<number | null>((resolveExit) => {
    child.on("error", (error) => {
      append(String(error));
      resolveExit(null);
    });
    child.on("close", (code) => resolveExit(code));
  });
  clearTimeout(timer);

  const finishedAt = Date.now();
  const dataDate = definition.auctionSession
    ? auctionDataDate(tail, definition.auctionSession, target)
    : await newestCandleDate(db);
  const missingPrints = definition.auctionSession && !dataDate;
  const status: JobOutcomeStatus = timedOut || exitCode !== 0 || missingPrints ? "failed" : "ok";
  const error = timedOut
    ? `timed out after ${Math.round(definition.timeoutMs / 1000)}s`
    : missingPrints
      ? `No verified ${definition.auctionSession} auction capture for ${target}`
      : status === "failed"
        ? `exit code ${exitCode ?? "null"}`
        : null;
  const summary = summarizeOutput(tail);

  await finishJobRun(db, {
    id: runId,
    jobId: definition.id,
    status: status === "ok" ? "ok" : "failed",
    finishedAt,
    exitCode,
    summary,
    error,
    outputTail: tail,
    dataDate,
  });
  log(
    `[jobs] ${definition.id} ${status} in ${Math.round((finishedAt - startedAt) / 1000)}s ` +
      `dataDate=${dataDate ?? "-"}${error === null ? "" : ` error=${error}`}`,
  );

  return {
    runId,
    jobId: definition.id,
    status,
    durationMs: finishedAt - startedAt,
    dataDate,
    summary,
    error,
    outputTail: tail,
  };
}
