import { randomUUID } from "node:crypto";
import { getMarketDefinition, isMarketTradingDay } from "@epoch/core";
import { type Db, listJobStates, reapStaleJobRuns } from "@epoch/db";
import { JOB_DEFINITIONS, jobDefinitionById } from "./definitions";
import { batchPlans, plans } from "./plans";
import { formatDataDate, type RunResult, runJob } from "./runner";
import type { JobDefinition, JobOutcomeStatus } from "./types";

const TICK_MS = 60_000;
const RETRY_AFTER_MS = 30 * 60 * 1_000;
const STALE_RUN_MS = 6 * 60 * 60 * 1_000;

/** Shanghai is UTC+8 with no DST: the exchange clock needs no tz database. */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;

export interface JobsScheduler {
  /** One pass; returns the definitions it ran (for tests). */
  tick(): Promise<string[]>;
  /** Manual trigger: begins a run in the background and returns its id at once. */
  trigger(jobId: string): Promise<{ runId: string; status: "running" | "skipped" }>;
  start(): void;
  stop(): void;
  definitionOf(jobId: string): JobDefinition | null;
}

interface SchedulerOptions {
  db: Db;
  log?: (line: string) => void;
  /** `JOBS_ENABLED=0` disables the loop but keeps manual triggers usable. */
  enabled?: boolean;
  repoRoot?: string;
}

/** `HH:MM` → { hour, minute }. */
function parseAt(at: string): { hour: number; minute: number } {
  const [hour, minute] = at.split(":").map(Number);
  return { hour: hour ?? 0, minute: minute ?? 0 };
}

/** Epoch ms of `<at>` on the Shanghai calendar day containing `reference`. */
function scheduledAtFor(reference: Date, at: string): number {
  const { hour, minute } = parseAt(at);
  const shanghai = new Date(reference.getTime() + SHANGHAI_OFFSET_MS);
  return Date.UTC(
    shanghai.getUTCFullYear(),
    shanghai.getUTCMonth(),
    shanghai.getUTCDate(),
    hour - 8,
    minute,
  );
}

function shanghaiDate(reference: Date): string {
  return formatDataDate(reference);
}

/** 1 = Monday … 7 = Sunday on the Shanghai calendar. */
function shanghaiWeekday(reference: Date): number {
  const day = new Date(reference.getTime() + SHANGHAI_OFFSET_MS).getUTCDay();
  return day === 0 ? 7 : day;
}

function isScheduledDay(definition: JobDefinition, reference: Date): boolean {
  const weekday = shanghaiWeekday(reference);
  if (
    definition.schedule.weekdaysOnly &&
    !isMarketTradingDay(
      new Date(reference.getTime() + SHANGHAI_OFFSET_MS),
      getMarketDefinition("cn"),
    )
  )
    return false;
  if (definition.schedule.cadence === "weekly" && weekday !== (definition.schedule.weekday ?? 1)) {
    return false;
  }
  return true;
}

/** Next due instant, used both for the scheduler and the UI countdown. */
export function nextDueAt(definition: JobDefinition, reference: Date): number {
  const today = scheduledAtFor(reference, definition.schedule.at);
  if (today > reference.getTime() && isScheduledDay(definition, reference)) return today;
  // Allow for exchange holidays longer than one week.
  for (let offset = 1; offset <= 21; offset += 1) {
    const candidate = new Date(reference.getTime() + offset * 24 * 60 * 60 * 1_000);
    if (!isScheduledDay(definition, candidate)) continue;
    return scheduledAtFor(candidate, definition.schedule.at);
  }
  return today;
}

export function createJobsScheduler(options: SchedulerOptions): JobsScheduler {
  const log = options.log ?? ((line: string) => console.log(line));
  const enabled = options.enabled !== false;
  const attemptsToday = new Map<
    string,
    { date: string; attempts: number; lastStatus: JobOutcomeStatus | null; lastAt: number }
  >();
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;
  const background = new Set<string>();

  async function tick(): Promise<string[]> {
    if (!enabled || ticking) return [];
    ticking = true;
    const ran: string[] = [];
    try {
      const states = new Map(
        (await listJobStates(options.db)).map((state) => [state.jobId, state]),
      );
      const now = new Date();
      const today = shanghaiDate(now);
      for (const definition of batchPlans(await plans(options.db))) {
        if (!definition.enabled) continue;
        const state = states.get(definition.id);
        if (state?.lastStatus === "running") continue;
        if (background.has(definition.id)) continue;
        if (!isScheduledDay(definition, now)) continue;
        const scheduled = scheduledAtFor(now, definition.schedule.at);
        if (now.getTime() < scheduled) continue;

        // Restart safety: the ledger is the source of truth, not in-memory state.
        // An API restart after the close must NOT re-run today's jobs (the first
        // version only deduped inside the process and re-ingested on every boot).
        const lastFinishedAt = state?.lastFinishedAt ?? null;
        if (
          state?.lastStatus === "ok" &&
          lastFinishedAt !== null &&
          shanghaiDate(new Date(lastFinishedAt)) === today
        ) {
          continue;
        }

        const record = attemptsToday.get(definition.id);
        if (record?.date === today) {
          // Retry only after a failure, and not more than three times a day.
          if (record.lastStatus === "ok") continue;
          if (record.attempts >= 3 || now.getTime() - record.lastAt < RETRY_AFTER_MS) continue;
        }

        const trigger = now.getTime() - scheduled > 10 * 60 * 1_000 ? "catch-up" : "schedule";
        const result = await runJob(options.db, definition, trigger, {
          repoRoot: options.repoRoot,
          log,
        });
        ran.push(definition.id);
        attemptsToday.set(definition.id, {
          date: today,
          attempts: (record?.date === today ? (record.attempts ?? 0) : 0) + 1,
          lastStatus: result.status,
          lastAt: Date.now(),
        });
        log(`[jobs] tick ran ${definition.id}: ${result.status}`);
      }
      return ran;
    } finally {
      ticking = false;
    }
  }

  async function trigger(jobId: string): Promise<{ runId: string; status: "running" | "skipped" }> {
    const definition = jobDefinitionById(jobId);
    if (definition === null) throw new Error(`unknown job: ${jobId}`);
    if (background.has(jobId)) return { runId: "", status: "skipped" };
    const runId = randomUUID();
    background.add(jobId);
    void runJob(options.db, definition, "manual", { repoRoot: options.repoRoot, log, runId })
      .catch((error: unknown) => {
        log(
          `[jobs] manual ${jobId} crashed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => background.delete(jobId));
    return { runId, status: "running" };
  }

  return {
    tick,
    trigger,
    definitionOf: (jobId: string) => jobDefinitionById(jobId),
    start() {
      if (timer !== null) return;
      void reapStaleJobRuns(options.db, { olderThanMs: STALE_RUN_MS });
      log(
        `[jobs] scheduler ${enabled ? "enabled" : "disabled"} · ` +
          `${JOB_DEFINITIONS.map((definition) => `${definition.id}@${definition.schedule.at}`).join(", ")}`,
      );
      timer = setInterval(() => {
        void tick().catch((error: unknown) =>
          log(`[jobs] tick failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      }, TICK_MS);
      timer.unref?.();
      // Boot tick: if the process was down at the scheduled time, this is the catch-up.
      void tick().catch(() => {});
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

/** Module-level singleton so HTTP handlers and boot share one scheduler. */
let current: JobsScheduler | null = null;

export function setJobsScheduler(scheduler: JobsScheduler | null): void {
  current = scheduler;
}

export function getJobsScheduler(): JobsScheduler | null {
  return current;
}

export type { RunResult };
