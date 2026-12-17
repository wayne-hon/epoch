import { getMarketDefinition, isMarketTradingDay } from "@epoch/core";
import type { Day } from "./event-board";
import type { Feed } from "./feed-calendar";
export type TraceRow = {
  id: string;
  runId: string;
  at: number;
  status: string;
  title: string;
  kind: string;
  trigger: string;
  duration: number | null;
  dataDate: string | null;
  doc?: number;
  endpoint?: string;
  count?: number;
  records?: number;
  reason?: string;
  http?: number;
  provider?: string;
};
export function scheduleRows(date: string, feeds: Feed[], tasks: Day["tasks"]): TraceRow[] {
  const result: TraceRow[] = [];
  const add = (id: string, title: string, trigger: string, at: number, endpoint: string) =>
    result.push({
      at,
      id,
      runId: id,
      kind: "plan",
      status: id.startsWith("job:") ? "scheduled" : "plan",
      title,
      trigger,
      duration: null,
      dataDate: null,
      endpoint,
    });
  for (const f of feeds)
    if (f.due != null) add(`by:${f.doc}`, f.title, `BY #${f.doc}`, f.due, f.id);
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return result;
  for (const j of tasks) {
    const s = j.schedule;
    if (!j.enabled || s.cadence === "background") continue;
    if (s.cadence === "weekly" && s.weekday !== (day.getUTCDay() || 7)) continue;
    if (s.weekdaysOnly && !isMarketTradingDay(day, getMarketDefinition("cn"))) continue;
    add(`job:${j.id}`, j.title, s.cadence, Date.parse(`${date}T${s.at}:00+08:00`), j.id);
  }
  return result;
}
export function traceSummary(rows: TraceRow[]) {
  const buckets = Array.from({ length: 24 }, (_, h) => ({ h, count: 0, errors: 0, expected: 0 }));
  let ok = 0,
    failed = 0,
    expected = 0,
    actual = 0;
  for (const e of rows) {
    const b = buckets[new Date(e.at + 28800000).getUTCHours()]!;
    const n = e.count ?? 1;
    if (e.kind === "plan" || e.status === "plan") {
      b.expected++;
      expected++;
      continue;
    }
    if (e.status === "running") continue;
    b.count += n;
    actual += n;
    if (e.status === "ok") ok += n;
    if (e.status === "failed") {
      b.errors += n;
      failed += n;
    }
  }
  return { ok, failed, expected, actual, buckets };
}
