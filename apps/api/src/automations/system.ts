import { randomUUID } from "node:crypto";
import { type Db, finishJobRun, startJobRun, traceLoop } from "@epoch/db";
import { JOB_DEFINITIONS } from "../jobs/definitions";
import { batchPlans, plans } from "../jobs/plans";
import { nextDueAt } from "../jobs/scheduler";

interface Registration {
  id: string;
  title: string;
  description: string;
  at: string;
  enabled: boolean;
  aggregate?: boolean;
  seconds?: number;
}
interface Counters {
  date: string;
  ok: number;
  failed: number;
  last: string;
  duration: number;
  at: number;
}
const registries = new WeakMap<Db, Map<string, Registration & { stats?: Counters }>>();
export function registerSystemJob(
  db: Db,
  definition: Registration,
  warn: (error: unknown) => void,
) {
  const registry = registries.get(db) ?? new Map();
  registries.set(db, registry);
  if (registry.has(definition.id) || JOB_DEFINITIONS.some((d) => d.id === definition.id))
    throw new Error(`Duplicate job: ${definition.id}`);
  const job: Registration & { stats?: Counters } = { ...definition };
  registry.set(job.id, job);
  let lastStart = 0;
  return async function observe<T>(work: () => Promise<T>, dataDate?: string): Promise<T> {
    const startedAt = Date.now();
    const control = (await plans(db)).get(job.id);
    if (
      !job.enabled ||
      control?.enabled === false ||
      startedAt - lastStart < (control?.seconds ?? job.seconds ?? 0) * 1000 - 500
    )
      return "skipped" as T;
    lastStart = startedAt;
    const id = randomUUID();
    const jobId = job.id;
    let recorded = false;
    if (!job.aggregate) {
      try {
        await startJobRun(db, { id, jobId, startedAt, trigger: "schedule" });
        recorded = true;
      } catch (error) {
        warn(error);
      }
    }
    let status: "ok" | "failed" | "skipped" = "failed";
    try {
      const value = await work();
      status = value === "skipped" ? "skipped" : "ok";
      return value;
    } finally {
      const finishedAt = Date.now();
      if (job.aggregate) {
        traceLoop(db, job.id, status, startedAt, finishedAt);
        const date = new Date(finishedAt + 28800000).toISOString().slice(0, 10);
        const previous = job.stats?.date === date ? job.stats : null;
        job.stats = {
          date,
          ok: (previous?.ok ?? 0) + Number(status === "ok"),
          failed: (previous?.failed ?? 0) + Number(status === "failed"),
          last: status,
          duration: finishedAt - startedAt,
          at: finishedAt,
        };
      }
      if (recorded)
        await finishJobRun(db, {
          id,
          jobId,
          status,
          finishedAt,
          exitCode: null,
          dataDate: dataDate ?? null,
        }).catch(warn);
    }
  };
}
export async function systemCatalog(
  db: Db,
  states: readonly { jobId: string; lastStatus: string | null; lastFinishedAt: number | null }[],
  now = new Date(),
) {
  const enabled = process.env.JOBS_ENABLED !== "0";
  const state = new Map(states.map((s) => [s.jobId, s]));
  const config = await plans(db);
  const scheduled = batchPlans(config).map((d) => ({
    template: d.template,
    seconds: null,
    available: enabled,
    id: d.id,
    title: d.title,
    description: d.description,
    schedule: d.schedule,
    enabled: enabled && d.enabled,
    next: enabled && d.enabled ? nextDueAt(d, now) : null,
    stats: null,
  }));
  const background = Array.from(registries.get(db)?.values() ?? [], (j) => ({
    id: j.id,
    template: j.id,
    available: j.enabled,
    seconds: config.get(j.id)?.seconds ?? j.seconds ?? null,
    title: j.title,
    description: j.description,
    schedule: { at: j.at, cadence: "background", weekdaysOnly: false },
    enabled: j.enabled && config.get(j.id)?.enabled !== false,
    next: null,
    stats: j.stats ?? null,
  }));
  return [...scheduled, ...background].map((task) => ({
    ...task,
    last: task.stats?.last ?? state.get(task.id)?.lastStatus ?? null,
    lastAt: task.stats?.at ?? state.get(task.id)?.lastFinishedAt ?? null,
  }));
}
