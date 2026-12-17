"use client";
import { cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Bot,
  CalendarClock,
  CircleAlert,
  CircleCheck,
  Database,
  RefreshCw,
  Server,
} from "lucide-react";
import { useState } from "react";
import { API_URL, ApiClientError, fetchJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

import { shanghaiToday, useFeedCalendar } from "./feed-calendar";
import { SystemPlans } from "./system-plans";
import { scheduleRows, type TraceRow, traceSummary } from "./trace-summary";
export type Day = {
  canEdit: boolean;
  enabled: boolean;
  agentEnabled: boolean;
  tasks: {
    title: string;
    id: string;
    description: string;
    schedule: { at: string; cadence: string; weekdaysOnly: boolean; weekday?: number };
    last: string | null;
    next: number | null;
    template: string;
    available: boolean;
    seconds: number | null;
    enabled: boolean;
    lastAt: number | null;
    stats: { date: string; ok: number; failed: number; duration: number } | null;
  }[];
  events: TraceRow[];
};
export function EventBoard({ view }: { view: "system" | "events" }) {
  const { t } = useI18n();
  const today = shanghaiToday();
  const [picked, setDate] = useState("");
  const date = picked || today;
  const [source, setSource] = useState("all");
  const [hour, setHour] = useState<number | null>(null);
  const [failures, onlyFailures] = useState(false);
  const [term, search] = useState("");
  const [limit, show] = useState(80);
  const q = useQuery({
    queryKey: ["automation-events", date],
    queryFn: () =>
      fetchJson<Day>(`${API_URL}/api/v1/agent/automation-events?date=${date}`, {
        credentials: "include",
      }),
    refetchInterval: date === today ? 15000 : false,
    enabled: !!date,
    retry: false,
  });
  const calendar = useFeedCalendar(date, view === "events");
  const labels: Record<string, string> = {
    all: t("agent.feeds.all"),
    system: t("agent.feeds.system"),
    agent: "Agent",
    loop: t("agent.feeds.loop"),
    feed: t("agent.feeds.feeds"),
    subscription: t("agent.feeds.subscription"),
    plan: t("agent.feeds.plans"),
  };
  const statuses: Record<string, string> = {
    scheduled: t("agent.feeds.plans"),
    plan: t("agent.feeds.plan"),
    running: t("agent.feeds.running"),
    ok: t("agent.feeds.ok"),
    failed: t("agent.feeds.failed"),
    empty: t("agent.feeds.empty"),
    partial: t("agent.feeds.partial"),
    aborted: t("agent.feeds.aborted"),
    skipped: t("agent.feeds.skip"),
  };
  const data = q.data;
  if (view === "system" && data)
    return <SystemPlans data={data} fetching={q.isFetching} refresh={q.refetch} />;
  const projection = scheduleRows(
    date,
    calendar.data?.feeds ?? [],
    date >= today ? (data?.tasks ?? []) : [],
  );
  const needle = term.trim().toLowerCase();
  const events = [...(data?.events ?? []), ...projection].filter(
    (e) =>
      (source === "all" || e.kind === source) &&
      `${e.title} #${e.doc ?? ""} ${e.provider ?? ""} ${e.endpoint ?? ""} ${e.trigger} ${e.reason ?? ""} ${e.runId}`
        .toLowerCase()
        .includes(needle),
  );
  const { ok, failed, expected, actual, buckets } = traceSummary(events);
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.count, b.expected)));
  const visible = events
    .filter(
      (e) =>
        (!failures || e.status === "failed") &&
        (hour === null || new Date(e.at + 28800000).getUTCHours() === hour),
    )
    .sort(
      (a, b) =>
        Number(a.kind === "plan") - Number(b.kind === "plan") ||
        (a.kind === "plan" ? a.at - b.at : b.at - a.at),
    );
  return (
    <section className="space-y-3 text-xs">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">{t("agent.feeds.trace")}</h2>
        <input
          className="rounded border border-border bg-background px-2 py-1"
          type="date"
          aria-label={t("agent.feeds.date")}
          value={date}
          onChange={(e) => {
            setDate(e.target.value === today ? "" : e.target.value);
            setHour(null);
            show(80);
          }}
        />
        <span className="text-muted">UTC+8</span>
        {data && (
          <span className="text-muted">
            {t("agent.feeds.schedule")} {data.enabled ? "ON" : "OFF"} · Agent{" "}
            {data.agentEnabled ? "ON" : "OFF"}
          </span>
        )}
        <button
          type="button"
          className="ml-auto"
          title={t("agent.feeds.refresh")}
          onClick={() => {
            void q.refetch();
            void calendar.refetch();
          }}
        >
          <RefreshCw className={cn("size-4", q.isFetching && "animate-spin")} />
        </button>
      </header>
      {(q.isError || calendar.isError) && (
        <p role="alert" className="text-down">
          {q.error instanceof ApiClientError ? q.error.status : ""} {t("agent.feeds.error")}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { icon: CalendarClock, label: t("agent.feeds.plans"), value: expected },
          { icon: Activity, label: t("agent.feeds.calls"), value: actual },
          { icon: CircleAlert, label: t("agent.feeds.failed"), value: failed },
          {
            icon: CircleCheck,
            label: t("agent.feeds.success"),
            value: ok + failed ? `${((100 * ok) / (ok + failed)).toFixed(1)}%` : "—",
          },
        ].map(({ icon: Icon, label, value }) => (
          <div key={label} className="border-l border-border pl-3">
            <span className="flex items-center gap-1 text-muted">
              <Icon className="size-3.5" />
              {label}
            </span>
            <strong className="num text-lg">{value}</strong>
          </div>
        ))}
      </div>
      {data && (source === "all" || source === "loop") && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
          <span>{t("agent.feeds.loop")}</span>
          {data.tasks
            .filter((task) => task.schedule.cadence === "background" && task.seconds)
            .map((task) => (
              <button
                type="button"
                key={task.id}
                title={task.description}
                onClick={() => {
                  setSource("loop");
                  search(task.id);
                }}
                className="rounded border border-border px-2 py-1 hover:bg-panel"
              >
                {task.title} · {task.enabled ? `${task.seconds}s` : t("agent.plans.paused")}
              </button>
            ))}
        </div>
      )}
      <div className="flex h-28 gap-1 border-b border-border">
        {buckets.map((b) => (
          <button
            type="button"
            key={b.h}
            title={`${b.h}:00 · ${t("agent.feeds.calls")} ${b.count} / ${t("agent.feeds.failed")} ${b.errors} / ${t("agent.feeds.plan")} ${b.expected}`}
            aria-pressed={hour === b.h}
            onClick={() => {
              setHour(hour === b.h ? null : b.h);
              show(80);
            }}
            className={cn(
              "relative flex min-w-0 flex-1 flex-col justify-end gap-1 hover:bg-panel",
              hour === b.h && "bg-accent/10",
            )}
          >
            <span className="num truncate text-[9px]">{b.count || ""}</span>
            <span
              className="flex w-full flex-col justify-end rounded-t-sm bg-teal-500/70"
              style={{ height: b.count ? `${Math.max(4, (60 * b.count) / max)}%` : "1px" }}
            >
              {b.errors > 0 && (
                <span
                  className="min-h-1 bg-red-500"
                  style={{ height: `${(100 * b.errors) / b.count}%` }}
                />
              )}
            </span>
            {b.expected > 0 && (
              <span
                className="absolute w-full border-t-2 border-dashed border-accent"
                style={{ bottom: `${20 + (60 * b.expected) / max}%` }}
              />
            )}
            <span className="num text-[9px] text-muted">
              {b.h % 2 === 0 ? String(b.h).padStart(2, "0") : " "}
            </span>
          </button>
        ))}
      </div>
      <p className="text-[11px] text-muted">
        {t("agent.feeds.scale")} {t("agent.feeds.unverified")}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <select
          aria-label={t("agent.feeds.source")}
          className="rounded border border-border bg-background p-1"
          value={source}
          onChange={(e) => {
            setSource(e.target.value);
            show(80);
          }}
        >
          {Object.entries(labels).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <input
          type="search"
          className="min-w-32 flex-1 border-b border-border bg-transparent p-1"
          aria-label={t("agent.feeds.search")}
          placeholder={t("agent.feeds.search")}
          value={term}
          onChange={(e) => search(e.target.value)}
        />
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={failures}
            onChange={(e) => onlyFailures(e.target.checked)}
          />
          {t("agent.feeds.failures")}
        </label>
        {hour !== null && (
          <button type="button" onClick={() => setHour(null)}>
            {hour}:00 ×
          </button>
        )}
      </div>
      {q.isPending ? (
        "…"
      ) : !visible.length ? (
        <p className="py-6 text-center text-muted">{t("agent.feeds.noData")}</p>
      ) : null}
      <div className="divide-y divide-border/50">
        {visible.slice(0, limit).map((e) => {
          const Icon =
            e.kind === "agent"
              ? Bot
              : e.kind === "plan"
                ? CalendarClock
                : e.kind === "feed"
                  ? Database
                  : Server;
          return (
            <div key={e.id} className="flex flex-wrap items-center gap-2 py-2">
              <time className="num text-muted">
                {new Date(e.at + 28800000).toISOString().slice(11, 19)}
              </time>
              <Icon className="size-3.5 text-accent" />
              <div className="min-w-32 flex-1">
                <strong className="break-all font-medium">{e.title}</strong>
                <div className="break-all text-[10px] text-muted" title={e.runId}>
                  {labels[e.kind]} · {e.provider} {e.doc ? `#${e.doc}` : ""} {e.trigger} ·{" "}
                  {e.endpoint ?? e.runId.slice(0, 8)}{" "}
                  {e.endpoint && (e.trigger === "batch" || e.kind === "subscription")
                    ? e.runId.slice(0, 8)
                    : null}{" "}
                  {e.dataDate} {e.reason && e.reason !== e.status ? e.reason : ""}{" "}
                  {e.http ? `HTTP ${e.http}` : ""}
                </div>
              </div>
              <div className="num text-right text-muted">
                {e.count ? `${e.count} ${t("agent.feeds.samples")} · ` : ""}
                {e.records != null ? `${e.records} ${t("agent.feeds.rows")} ` : ""}
                {e.duration !== null ? `${e.duration} ms` : ""}
              </div>
              <span
                className={cn(
                  "min-w-12 text-right",
                  e.status === "ok"
                    ? "text-teal-500"
                    : e.status === "failed"
                      ? "text-red-500"
                      : "text-muted",
                )}
              >
                {statuses[e.status] ?? e.status}
              </span>
            </div>
          );
        })}
      </div>
      {limit < visible.length && (
        <button type="button" className="w-full text-accent" onClick={() => show((n) => n + 80)}>
          {t("agent.feeds.more")} · {visible.length - limit}
        </button>
      )}
    </section>
  );
}
