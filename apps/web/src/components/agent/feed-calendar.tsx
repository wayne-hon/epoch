"use client";
import { cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, Radio, Search } from "lucide-react";
import { useState } from "react";
import { API_URL, fetchJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

export type Feed = {
  id: string;
  title: string;
  market: string;
  provider: string;
  doc?: number;
  rule: string;
  at?: string;
  until?: string;
  weekly?: boolean;
  intraday?: boolean;
  seconds?: number;
  due?: number | null;
  ttl: number;
  timeout: number;
  sample?: Record<string, unknown>;
  bindings: { id: string; enabled: boolean; params?: Record<string, unknown> }[];
};
type Calendar = { enabled: boolean; canEdit: boolean; configured: boolean; feeds: Feed[] };
export const shanghaiToday = () => new Date(Date.now() + 28800000).toISOString().slice(0, 10);
export function useFeedCalendar(date: string, enabled = true) {
  return useQuery({
    queryKey: ["feed-calendar", date],
    queryFn: () =>
      fetchJson<Calendar>(`${API_URL}/api/v1/agent/feed-calendar?date=${date}`, {
        credentials: "include",
      }),
    enabled,
    retry: false,
    refetchInterval: date === shanghaiToday() ? 60000 : false,
  });
}
const groups = ["all", "daily", "weekly", "live", "archive", "demand", "active"] as const;
function match(f: Feed, group: (typeof groups)[number]) {
  switch (group) {
    case "all":
      return true;
    case "weekly":
      return f.weekly;
    case "daily":
      return f.at && !f.weekly;
    case "live":
      return f.intraday;
    case "active":
      return f.bindings.some((b) => b.enabled);
    default:
      return f.rule === group;
  }
}
export function FeedCalendar() {
  const { t } = useI18n();
  const [group, select] = useState<(typeof groups)[number]>("all");
  const [term, search] = useState("");
  const [selected, open] = useState<number>();
  const [params, edit] = useState("");
  const [error, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  const q = useFeedCalendar(shanghaiToday());
  const feeds = (q.data?.feeds ?? []).filter((f) =>
    `${f.provider} ${f.id} ${f.title} #${f.doc ?? ""} ${f.at ?? ""}`
      .toLowerCase()
      .includes(term.trim().toLowerCase()),
  );
  const shown = feeds
    .filter((f) => match(f, group))
    .sort((a, b) => (a.at ?? "99").localeCompare(b.at ?? "99") || (a.doc ?? 999) - (b.doc ?? 999));
  async function save(doc: number, enabled: boolean, p?: Record<string, unknown>) {
    setBusy(true);
    fail(false);
    try {
      await fetchJson(`${API_URL}/api/v1/agent/feed-subscriptions`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc, enabled, params: p ?? JSON.parse(params) }),
      });
      await q.refetch();
      open(undefined);
    } catch {
      fail(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 text-xs">
      <header className="flex flex-wrap items-center gap-2">
        <CalendarClock className="size-4 text-accent" />
        <h2 className="text-base font-semibold">{t("agent.feeds.calendar")}</h2>
        <span className="num text-muted">UTC+8</span>
        <label className="ml-auto flex items-center gap-1 border-b border-border p-1">
          <Search className="size-3" />
          <input
            className="w-52 bg-transparent"
            aria-label={t("agent.feeds.search")}
            type="search"
            value={term}
            onChange={(e) => search(e.target.value)}
            placeholder={t("agent.feeds.search")}
          />
        </label>
      </header>
      <p className="text-muted">{t("agent.feeds.hint")}</p>
      {q.data && (!q.data.enabled || !q.data.configured) && (
        <p className="text-amber-500">{t("agent.feeds.off")}</p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {groups.map((g) => (
          <button
            type="button"
            key={g}
            aria-pressed={g === group}
            onClick={() => select(g)}
            className={cn(
              "rounded px-2 py-1",
              group === g ? "bg-accent/10 text-accent" : "text-muted hover:bg-panel",
            )}
          >
            {t(`agent.feeds.${g}`)}{" "}
            <span className="num">{feeds.filter((f) => match(f, g)).length}</span>
          </button>
        ))}
      </div>
      {((error && !selected) || q.isError) && (
        <p role="alert" className="text-down">
          {t(error ? "agent.feeds.bad" : "agent.feeds.error")}
        </p>
      )}
      {q.isPending ? "…" : !shown.length ? t("agent.feeds.noData") : null}
      <div className="divide-y divide-border/60 rounded-lg border border-border bg-panel/30 px-3">
        {shown.map((f) => (
          <div key={`${f.id}:${f.doc}`} className="py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="w-40 shrink-0 text-muted">
                {f.at ? (
                  <>
                    <span>{t(f.weekly ? "agent.feeds.weekly" : "agent.feeds.daily")}</span>{" "}
                    <strong className="num text-foreground">
                      {f.at}
                      {f.until ? `–${f.until}` : ""}
                    </strong>
                  </>
                ) : null}
                {f.intraday ? (
                  <span className="flex items-center gap-1 text-teal-500">
                    <Radio className="size-3" />
                    {f.seconds
                      ? `${t("agent.feeds.live")} · ${f.seconds / 60} min`
                      : f.at
                        ? `${t("agent.feeds.live")} · 5/15/30/60 min`
                        : t("agent.feeds.liveNow")}
                  </span>
                ) : null}
                {!f.at && !f.intraday
                  ? t(f.rule === "archive" ? "agent.feeds.archive" : "agent.feeds.demand")
                  : null}
              </div>
              <div className="min-w-40 flex-1">
                <strong>{f.title}</strong>
                <div className="break-all font-mono text-[10px] text-muted">
                  {f.doc ? `BY #${f.doc}` : f.provider} · {f.id}
                </div>
              </div>
              <div className="num text-[10px] text-muted">
                TTL {f.ttl}s · {t("agent.feeds.timeout")} {f.timeout / 1000}s
              </div>
              {f.at && f.sample && f.doc && (
                <button
                  type="button"
                  disabled={busy}
                  className="rounded border border-border px-2 py-1 text-accent"
                  onClick={() => {
                    fail(false);
                    open(f.doc);
                    edit(JSON.stringify(f.sample, null, 2));
                  }}
                >
                  {t("agent.feeds.subscribe")}
                </button>
              )}
            </div>
            {f.doc &&
              f.bindings.map((b) => (
                <div
                  key={b.id}
                  className="mt-1 flex flex-wrap items-center gap-2 rounded bg-panel px-2 py-1"
                >
                  <span className={b.enabled ? "text-teal-500" : "text-muted"}>
                    {b.enabled ? t("agent.feeds.active") : t("agent.feeds.stop")}
                  </span>
                  <code className="break-all">
                    {b.id.slice(0, 8)} {b.params && JSON.stringify(b.params)}
                  </code>
                  {b.params && (
                    <button
                      type="button"
                      className="ml-auto text-accent"
                      disabled={busy}
                      onClick={() => void save(f.doc!, !b.enabled, b.params)}
                    >
                      {t(b.enabled ? "agent.feeds.stop" : "agent.feeds.resume")}
                    </button>
                  )}
                </div>
              ))}
            {selected && selected === f.doc && (
              <form
                className="mt-2 max-w-2xl space-y-3 rounded-lg bg-panel p-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(selected, true);
                }}
              >
                <label>
                  {t("agent.feeds.params")}
                  <textarea
                    className="mt-1 block w-full rounded border border-border bg-background p-2 font-mono"
                    rows={5}
                    value={params}
                    onChange={(e) => edit(e.target.value)}
                  />
                </label>
                {error && (
                  <p role="alert" className="text-red-500">
                    {t("agent.feeds.bad")}
                  </p>
                )}
                <div className="flex gap-4">
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded border border-accent/30 bg-accent/10 px-3 py-1.5 font-medium text-accent"
                  >
                    {t("agent.feeds.save")}
                  </button>
                  <button type="button" onClick={() => open(undefined)}>
                    {t("agent.feeds.cancel")}
                  </button>
                </div>
              </form>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
