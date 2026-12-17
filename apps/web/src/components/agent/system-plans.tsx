import { cn } from "@epoch/ui";
import { ChevronRight, Clock, Plus, RefreshCw, Repeat, Save, X } from "lucide-react";
import { useRef, useState } from "react";
import { API_URL, fetchJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { Day } from "./event-board";

type Task = Day["tasks"][number];
const background = (j: Task) => j.schedule.cadence === "background";
const hourOf = (j: Task) => Number(j.schedule.at.slice(0, 2));
const clock = (at: number | null) =>
  at ? new Date(at + 28800000).toISOString().slice(5, 16).replace("T", " ") : "—";
const grid =
  "grid grid-cols-[minmax(0,1fr)_auto_18px] items-center gap-x-3 gap-y-1 px-3 @3xl:grid-cols-[minmax(0,1.5fr)_1fr_1.2fr_1fr_80px_18px]";
export function SystemPlans({
  data,
  refresh,
  fetching,
}: {
  data: Day;
  refresh: () => Promise<unknown>;
  fetching: boolean;
}) {
  const { t, locale } = useI18n();
  const zh = locale === "zh";
  const [hour, setHour] = useState<number | null>(null);
  const [filter, setFilter] = useState("all");
  const [selected, select] = useState<Task | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const jobs = data.tasks;
  const fixed = jobs
    .filter((j) => !background(j))
    .sort((a, b) => a.schedule.at.localeCompare(b.schedule.at));
  const templates = fixed.filter((j) => j.available && j.id === j.template);
  const editable = data.canEdit && (!selected || selected.available);
  const buckets = Array.from({ length: 24 }, (_, h) =>
    fixed.filter((j) => j.enabled && hourOf(j) === h),
  );
  const max = Math.max(1, ...buckets.map((b) => b.length));
  const filters = [
    ["all", t("agent.plans.all"), jobs],
    ["active", t("agent.plans.enabled"), jobs.filter((j) => j.enabled)],
    ["paused", t("agent.plans.off"), jobs.filter((j) => !j.enabled)],
    ["failed", t("agent.plans.failed"), jobs.filter((j) => j.last === "failed")],
  ] as const;
  const filtered = filters.find(([id]) => id === filter)?.[2] ?? jobs;
  const sections = [
    {
      label: t("agent.plans.schedules"),
      Icon: Clock,
      rows: fixed.filter((j) => filtered.includes(j) && (hour === null || hourOf(j) === hour)),
    },
    {
      label: t("agent.plans.background"),
      Icon: Repeat,
      rows: hour === null ? filtered.filter(background) : [],
    },
  ];
  function show(task: Task | null) {
    select(task);
    setMessage("");
    setError("");
    dialog.current?.querySelector("form")?.reset();
    dialog.current?.showModal();
  }
  function period(j: Task) {
    if (j.seconds)
      return [
        t("agent.plans.seconds", { seconds: j.seconds }),
        j.schedule.at.includes(":") ? j.schedule.at : null,
      ]
        .filter(Boolean)
        .join(" · ");
    if (background(j)) return j.schedule.at;
    return `${j.schedule.cadence === "weekly" ? new Intl.DateTimeFormat(zh ? "zh-CN" : "en-US", { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2026, 0, 4 + (j.schedule.weekday ?? 1))) : j.schedule.weekdaysOnly ? (t("agent.plans.weekdays")) : (t("agent.plans.daily"))} ${j.schedule.at}`;
  }
  function status(j: Task) {
    return !j.available
      ? t("agent.plans.locked")
      : j.enabled
        ? t("agent.plans.enabled")
        : t("agent.plans.paused");
  }
  function result(s: string | null) {
    if (!s) return "—";
    return zh
      ? ((
          {
            ok: t("agent.feeds.ok"),
            failed: t("agent.feeds.failed"),
            running: t("agent.feeds.running"),
            skipped: t("agent.feeds.skip"),
          } as Record<string, string>
        )[s] ?? s)
      : s;
  }
  async function submit(form: HTMLFormElement) {
    const values = new FormData(form);
    setBusy(true);
    setError("");
    try {
      await fetchJson(`${API_URL}/api/v1/agent/system-plans`, {
        credentials: "include",
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: selected?.id,
          template: selected?.template ?? values.get("template"),
          enabled: values.has("enabled"),
          at: values.get("at") ?? undefined,
          seconds: values.has("seconds") ? Number(values.get("seconds")) : undefined,
        }),
      });
      await refresh();
      setHour(null);
      setFilter("all");
      dialog.current?.close();
      setMessage(selected ? t("agent.plans.saved") : t("agent.plans.createdPaused"));
    } catch {
      setError(t("agent.plans.checkPermissionsOrDuplicateSchedules"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="@container min-w-0 space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-semibold">{t("agent.plans.scheduleOverview")}</h2>
        <span className="text-muted">
          UTC+8 · {t("agent.plans.batch")}{" "}
          {data.enabled ? t("agent.plans.on") : t("agent.plans.offLabel")}
        </span>
        <button
          type="button"
          className="ml-auto rounded p-2 hover:bg-panel"
          title={t("agent.plans.refresh")}
          onClick={() => void refresh()}
        >
          <RefreshCw className={cn("size-3.5", fetching && "animate-spin")} />
        </button>
        {data.canEdit && templates.length > 0 && (
          <button
            type="button"
            onClick={() => show(null)}
            className="inline-flex items-center gap-1 rounded-md bg-foreground px-3 py-2 text-background"
          >
            <Plus className="size-3.5" />
            {t("agent.plans.newSchedule")}
          </button>
        )}
      </div>
      <div className="flex items-end justify-between text-muted">
        <span>{t("agent.plans.enabledSchedulesByHour")}</span>
        {hour !== null && (
          <button
            type="button"
            className="flex items-center gap-1 text-foreground"
            onClick={() => setHour(null)}
          >
            {hour}:00 <X className="size-3" />
          </button>
        )}
      </div>
      <div className="grid grid-cols-24 gap-0.5 @xl:gap-1">
        {buckets.map((b, h) => (
          <button
            key={h}
            type="button"
            disabled={!b.length}
            aria-label={`${h}:00 · ${b.length}`}
            aria-pressed={hour === h}
            title={b.map((j) => `${j.schedule.at} ${j.title}`).join(" / ")}
            onClick={() => {
              setHour(h === hour ? null : h);
              setFilter("active");
            }}
            className="min-w-0"
          >
            <span
              className={cn(
                "relative grid h-8 place-items-center rounded-sm bg-panel/60",
                hour === h && "ring-2 ring-teal-600",
                b.length && "hover:ring-1 hover:ring-teal-500",
              )}
            >
              <span
                className="absolute inset-x-0 bottom-0 rounded-sm bg-teal-500/35"
                style={{ height: `${(100 * b.length) / max}%` }}
              />
              <strong className="relative num">{b.length || ""}</strong>
            </span>
            <span
              className={cn(
                "num mt-1 block text-[10px] text-muted",
                h % 3 !== 0 && "invisible @xl:visible",
              )}
            >
              {String(h).padStart(2, "0")}
            </span>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {filters.map(([id, label, list]) => (
          <button
            key={id}
            type="button"
            aria-pressed={filter === id}
            className={cn(
              "rounded-md px-2 py-1.5 text-muted hover:text-foreground",
              filter === id && "bg-panel text-foreground font-medium",
            )}
            onClick={() => {
              setHour(null);
              setFilter(id);
            }}
          >
            {label} <span className="num">{list.length}</span>
          </button>
        ))}
        <span role="status" className="ml-auto text-muted">
          {message}
        </span>
      </div>
      {sections.every((s) => !s.rows.length) && (
        <p className="py-8 text-center text-muted">{t("agent.plans.noMatchingTasks")}</p>
      )}
      {sections.map(
        ({ label, Icon, rows }) =>
          rows.length > 0 && (
            <section key={label}>
              <div className={cn(grid, "bg-panel/60 py-2 text-[11px] text-muted")}>
                <h3 className="col-span-full flex items-center gap-2 text-xs font-medium text-foreground @3xl:col-span-1">
                  <Icon className="size-3.5" />
                  {label} · {rows.length}
                </h3>
                {[
                  t("agent.plans.schedule"),
                  t("agent.plans.lastRun"),
                  t("agent.plans.nextRun"),
                  t("agent.plans.status"),
                ].map((v) => (
                  <span key={v} className="hidden @3xl:block">
                    {v}
                  </span>
                ))}
              </div>
              {rows.map((j) => (
                <button
                  key={j.id}
                  type="button"
                  onClick={() => show(j)}
                  className={cn(
                    grid,
                    "w-full border-b border-border/60 py-3 text-left transition-colors hover:bg-panel/40",
                  )}
                >
                  <span className="truncate font-medium">{zh ? j.title : j.id}</span>
                  <span className="num row-start-2 text-muted @3xl:row-auto">{period(j)}</span>
                  <span className="num hidden items-center gap-1.5 @3xl:flex">
                    <span className={cn(j.last === "failed" && "text-red-500")}>
                      {result(j.last)}
                    </span>
                    {j.last && j.last !== "running" && clock(j.lastAt)}
                  </span>
                  <span className="num hidden text-muted @3xl:block">{clock(j.next)}</span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 text-[11px]",
                      j.enabled ? "text-foreground" : "text-muted",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        j.enabled ? "bg-teal-500" : "bg-faint",
                      )}
                    />
                    {status(j)}
                  </span>
                  <ChevronRight className="size-4 text-muted" />
                </button>
              ))}
            </section>
          ),
      )}
      <dialog
        ref={dialog}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        aria-labelledby="plan-name"
        className="fixed inset-0 m-auto w-[26rem] max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-background p-5 text-foreground shadow-xl backdrop:bg-black/40"
      >
        <form
          key={selected?.id ?? "new"}
          className="space-y-4 text-xs"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          <div className="flex items-center justify-between">
            <h3 id="plan-name" className="text-sm font-semibold">
              {selected?.title ?? t("agent.plans.newSchedule")}
            </h3>
            <button
              type="button"
              title={t("agent.plans.close")}
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              <X className="size-4" />
            </button>
          </div>
          {selected ? (
            <>
              <p className="leading-5 text-muted">
                {selected.description.replace(/^\d{2}:\d{2}\s*/, "")}
              </p>
              <p>
                {period(selected)} · {status(selected)}
              </p>
              <p>
                {t("agent.plans.lastRun")} {clock(selected.lastAt)} · {result(selected.last)}
                <br />
                {t("agent.plans.nextRun")} {clock(selected.next)}
              </p>
              {selected.stats && (
                <p>
                  {selected.stats.date} · {selected.stats.ok} OK · {selected.stats.failed}{" "}
                  {t("agent.plans.failedLabel")} · {selected.stats.duration} ms
                </p>
              )}
            </>
          ) : (
            <select
              required
              className="w-full rounded border border-border bg-background p-2"
              name="template"
              aria-label={t("agent.plans.template")}
            >
              {templates.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.title}
                </option>
              ))}
            </select>
          )}
          {editable && (
            <>
              {selected?.seconds ? (
                <label className="flex justify-between">
                  {t("agent.plans.intervalS")}
                  <input
                    className="w-24 rounded border border-border bg-background p-1"
                    name="seconds"
                    type="number"
                    min={5}
                    max={3600}
                    step={5}
                    required
                    defaultValue={selected.seconds}
                  />
                </label>
              ) : (
                (!selected || !background(selected)) && (
                  <label className="flex items-center justify-between">
                    {t("agent.plans.time")} · UTC+8
                    <input
                      name="at"
                      className="rounded border border-border bg-background p-1"
                      type="time"
                      defaultValue={selected?.schedule.at}
                      required
                    />
                  </label>
                )
              )}
              {selected && (
                <label className="flex items-center gap-2">
                  <input type="checkbox" defaultChecked={selected.enabled} name="enabled" />
                  {t("agent.plans.enabledLabel")}
                </label>
              )}
              {error && (
                <p role="alert" className="text-red-500">
                  {error}
                </p>
              )}
              <button
                type="submit"
                disabled={busy}
                className="ml-auto flex items-center gap-2 rounded-md bg-foreground px-3 py-2 text-background"
              >
                <Save className="size-4" />
                {selected ? t("agent.plans.save") : t("agent.plans.createPaused")}
              </button>
            </>
          )}
        </form>
      </dialog>
    </div>
  );
}
