import { type Db, schema } from "@epoch/db";
import { and, desc, eq, gte, isNull, lt, or } from "drizzle-orm";
import { feedEvents } from "./feeds";
import { systemCatalog } from "./system";

export async function eventDay(db: Db, userId: string | null, date: string) {
  const start = Date.parse(`${date}T00:00:00+08:00`),
    end = start + 86400000;
  const { jobRuns: j, jobState: s, auditLog: a } = schema;
  const states = await db.select().from(s);
  const runs = await db
    .select({
      id: j.id,
      job: j.jobId,
      status: j.status,
      trigger: j.trigger,
      started: j.startedAt,
      finished: j.finishedAt,
      duration: j.durationMs,
      dataDate: j.dataDate,
    })
    .from(j)
    .where(
      or(
        and(gte(j.startedAt, start), lt(j.startedAt, end)),
        and(gte(j.finishedAt, start), lt(j.finishedAt, end)),
      ),
    );
  const agent = await db
    .select({ id: a.id, at: a.createdAt, action: a.action, payload: a.payload })
    .from(a)
    .where(
      and(
        eq(a.entity, "agent.execution"),
        userId === null ? isNull(a.actorId) : eq(a.actorId, userId),
        gte(a.createdAt, new Date(start)),
        lt(a.createdAt, new Date(end)),
      ),
    )
    .orderBy(desc(a.createdAt));
  const tasks = await systemCatalog(db, states);
  const events = runs.flatMap((r) =>
    [
      { at: r.started, status: "running", duration: null },
      ...(r.finished === null ? [] : [{ at: r.finished, status: r.status, duration: r.duration }]),
    ]
      .filter((e) => e.at >= start && e.at < end)
      .map((e) => ({
        ...e,
        id: `${r.id}:${e.status}`,
        runId: r.id,
        kind: "system",
        title: tasks.find((t) => t.id === r.job)?.title ?? r.job,
        trigger: r.trigger,
        dataDate: r.dataDate,
      })),
  ) as Array<{
    at: number;
    status: string;
    duration: number | null;
    id: string;
    runId: string;
    kind: string;
    title: string;
    trigger: string;
    dataDate: string | null;
  }>;
  for (const row of agent) {
    const p = row.payload;
    events.push({
      at: row.at.getTime(),
      id: row.id,
      kind: "agent",
      title: String(p?.mode ?? "standard"),
      status: row.action.slice(6),
      trigger: String(p?.trigger ?? "agent"),
      duration: typeof p?.duration === "number" ? p.duration : null,
      runId: String(p?.runId ?? row.id),
      dataDate: null,
    });
  }
  return {
    date,
    enabled: process.env.JOBS_ENABLED !== "0",
    agentEnabled: process.env.AUTOMATIONS_ENABLED !== "0",
    tasks,
    events: [
      ...events,
      ...(await feedEvents(db, start, end)).map((e) =>
        e.kind === "loop"
          ? { ...e, title: tasks.find((j) => j.id === e.endpoint)?.title ?? e.title }
          : e,
      ),
    ].sort((a, b) => b.at - a.at),
  };
}
