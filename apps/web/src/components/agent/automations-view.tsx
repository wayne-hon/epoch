"use client";

import { Button, Card, cn } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Pencil, Play, Plus, Trash2, Zap } from "lucide-react";
import { useState } from "react";
import {
  type Automation,
  type AutomationInput,
  createAgentAutomation,
  deleteAgentAutomation,
  listAgentAutomations,
  runAgentAutomation,
  updateAgentAutomation,
} from "@/lib/agent-automations";
import { listAgentPresets } from "@/lib/agent-presets";
import { useI18n } from "@/lib/i18n";
import { AuctionFlow } from "./auction-flow";
import { EventBoard } from "./event-board";
import { FeedCalendar } from "./feed-calendar";
import { SessionBinding } from "./session-binding";

interface Draft {
  days: number[];
  name: string;
  kind: "schedule" | "condition";
  enabled: boolean;
  prompt: string;
  sessionId: string;
  presetId: string;
  time: string;
  symbol: string;
  metric: "price" | "changePercent";
  operator: "gte" | "lte";
  value: string;
}

const EMPTY_DRAFT: Draft = {
  days: [0, 1, 2, 3, 4, 5, 6],
  name: "",
  kind: "schedule",
  enabled: true,
  prompt: "",
  sessionId: "",
  presetId: "",
  time: "08:30",
  symbol: "600519.SH",
  metric: "price",
  operator: "gte",
  value: "1500",
};

function draftOf(automation: Automation): Draft {
  return {
    name: automation.name,
    days: automation.schedule?.daysOfWeek ?? EMPTY_DRAFT.days,
    kind: automation.kind,
    enabled: automation.enabled,
    prompt: automation.prompt,
    sessionId: automation.sessionId ?? "",
    presetId: automation.presetId ?? "",
    time: automation.schedule?.time ?? "08:30",
    symbol: automation.condition?.symbol ?? "600519.SH",
    metric: automation.condition?.metric ?? "price",
    operator: automation.condition?.operator ?? "gte",
    value: automation.condition === null ? "1500" : String(automation.condition.value),
  };
}

function toInput(draft: Draft): AutomationInput {
  return {
    name: draft.name.trim(),
    kind: draft.kind,
    enabled: draft.enabled,
    prompt: draft.prompt.trim(),
    sessionId: draft.sessionId || null,
    presetId: draft.presetId.length === 0 ? null : draft.presetId,
    schedule: draft.kind === "schedule" ? { time: draft.time, daysOfWeek: draft.days } : null,
    condition:
      draft.kind === "condition"
        ? {
            symbol: draft.symbol.trim(),
            metric: draft.metric,
            operator: draft.operator,
            value: Number(draft.value),
          }
        : null,
  };
}

function validDraft(draft: Draft): boolean {
  if (draft.name.trim().length === 0 || draft.prompt.trim().length === 0) return false;
  if (draft.kind === "schedule") return /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time);
  return (
    draft.symbol.trim().length > 0 &&
    draft.value.trim().length > 0 &&
    Number.isFinite(Number(draft.value))
  );
}

function statusTone(status: Automation["lastStatus"]): string {
  switch (status) {
    case "running":
      return "text-warning";
    case "completed":
      return "text-up";
    case "failed":
      return "text-down";
    default:
      return "text-faint";
  }
}

export function AutomationsView({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const { t, formatDate } = useI18n();
  const [view, setView] = useState<"system" | "agent" | "calendar" | "events">("agent");

  const [eventDraft, setEventDraft] = useState(false);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const automationsQuery = useQuery({
    queryKey: ["agent-automations"],
    queryFn: listAgentAutomations,
    refetchInterval: 15000,
    retry: false,
  });
  const presetsQuery = useQuery({ queryKey: ["agent-presets"], queryFn: listAgentPresets });

  const invalidate = (): Promise<unknown> =>
    queryClient.invalidateQueries({ queryKey: ["agent-automations"] });

  function startCreate(): void {
    setEventDraft(false);
    setView("agent");
    setEditingId(null);
    setDraft({ ...EMPTY_DRAFT });
    setError(null);
    setNotice(null);
  }

  function startEdit(automation: Automation): void {
    setEventDraft(false);
    setEditingId(automation.id);
    setDraft(draftOf(automation));
    setError(null);
    setNotice(null);
  }

  async function save(): Promise<void> {
    if (draft === null || busy) return;
    if (!validDraft(draft)) {
      setError(t("agent.automations.validation"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const input = toInput(draft);
      if (editingId === null) {
        await createAgentAutomation(input);
        setNotice(t("agent.automations.notice.created"));
      } else {
        await updateAgentAutomation(editingId, input);
        setNotice(t("agent.automations.notice.saved"));
      }
      void queryClient.invalidateQueries({ queryKey: ["agent-sessions"] });
      setDraft(null);
      setEditingId(null);
      await invalidate();
    } catch {
      setError(t("agent.automations.error"));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(automation: Automation): Promise<void> {
    setError(null);
    try {
      await updateAgentAutomation(automation.id, { enabled: !automation.enabled });
      await invalidate();
    } catch {
      setError(t("agent.automations.error"));
    }
  }

  async function runNow(automation: Automation): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await runAgentAutomation(automation.id);
      setNotice(t("agent.automations.notice.run"));
      await invalidate();
    } catch {
      setError(t("agent.automations.error"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(automation: Automation): Promise<void> {
    if (!window.confirm(t("agent.automations.deleteConfirm"))) return;
    setError(null);
    try {
      await deleteAgentAutomation(automation.id);
      setNotice(t("agent.automations.notice.deleted"));
      await invalidate();
    } catch {
      setError(t("agent.automations.error"));
    }
  }

  function openSession(id: string): void {
    onOpenSession(id);
  }

  const automations = automationsQuery.data ?? [];

  return (
    <div className="flex min-h-0 flex-col gap-3 p-3">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-base font-semibold text-foreground">
            {t("agent.automations.title")}
          </h1>
        </div>
        {view === "agent" && (
          <Button size="sm" onClick={startCreate} disabled={busy}>
            <Plus className="mr-1 size-3" />
            {t("agent.automations.new")}
          </Button>
        )}
      </header>
      <div className="flex flex-wrap gap-4 border-b border-border text-xs">
        {(["agent", "system", "calendar", "events"] as const).map((v, i) => (
          <button
            type="button"
            className={cn(
              "border-b-2 py-2",
              view === v ? "border-accent text-foreground" : "border-transparent text-muted",
            )}
            aria-pressed={view === v}
            key={v}
            onClick={() => setView(v)}
          >
            {
              [
                t("agent.feeds.agents"),
                t("agent.feeds.system"),
                t("agent.feeds.calendar"),
                t("agent.feeds.trace"),
              ][i]
            }
          </button>
        ))}
      </div>
      {view === "calendar" ? (
        <FeedCalendar />
      ) : view !== "agent" ? (
        <EventBoard key={view} view={view} />
      ) : (
        <>
          {!draft && !eventDraft && <AuctionFlow open={openSession} />}
          {eventDraft && (
            <div className="space-y-2 border-y border-border py-3">
              <div className="flex flex-wrap gap-3 text-xs">
                <button type="button" onClick={startCreate}>
                  {t("agent.automations.kind.schedule")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    startCreate();
                    setDraft({ ...EMPTY_DRAFT, kind: "condition" });
                  }}
                >
                  {t("agent.automations.kind.condition")}
                </button>
                <strong className="text-accent">{t("agent.task.eventSubscription")}</strong>
                <button type="button" className="ml-auto" onClick={() => setEventDraft(false)}>
                  {t("agent.task.back")}
                </button>
              </div>
              <AuctionFlow editing open={openSession} />
            </div>
          )}
          {!draft && !eventDraft && !automations.some((a) => a.presetId === "dragon") && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2 text-xs">
              <span>{t("agent.task.dragonWeekdays0925InactiveTemplate")}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setEventDraft(true);
                }}
              >
                <Plus className="size-3" />
                {t("agent.task.useTemplate")}
              </Button>
            </div>
          )}
          {automationsQuery.isError && <p role="alert">{t("agent.automations.error")}</p>}

          {error !== null ? (
            <p className="rounded border border-down/30 bg-down/10 px-2 py-1 text-[10px] text-down">
              {error}
            </p>
          ) : null}
          {notice !== null ? (
            <p className="rounded border border-up/30 bg-up/10 px-2 py-1 text-[10px] text-up">
              {notice}
            </p>
          ) : null}

          {draft !== null ? (
            <Card className="space-y-3 p-3">
              <div className="flex items-center gap-2">
                {(["schedule", "condition"] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() =>
                      setDraft((state) => (state === null ? state : { ...state, kind }))
                    }
                    className={cn(
                      "rounded border px-2 py-1 text-[10px] transition-colors",
                      draft.kind === kind
                        ? "border-border-strong bg-panel text-foreground"
                        : "border-border/70 text-muted hover:text-foreground",
                    )}
                  >
                    {t(
                      kind === "schedule"
                        ? "agent.automations.kind.schedule"
                        : "agent.automations.kind.condition",
                    )}
                  </button>
                ))}
                {!editingId && (
                  <button
                    type="button"
                    className="rounded border border-border px-2 py-1 text-[10px]"
                    onClick={() => {
                      setDraft(null);
                      setEventDraft(true);
                    }}
                  >
                    {t("agent.task.eventSubscription")}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={
                    draft.enabled ? t("agent.automations.enabled") : t("agent.automations.disabled")
                  }
                  onClick={() =>
                    setDraft((state) =>
                      state === null ? state : { ...state, enabled: !state.enabled },
                    )
                  }
                  className={cn(
                    "ml-auto rounded border px-2 py-1 text-[10px]",
                    draft.enabled ? "border-up/40 bg-up/10 text-up" : "border-border/70 text-faint",
                  )}
                >
                  {draft.enabled ? t("agent.automations.enabled") : t("agent.automations.disabled")}
                </button>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <Field label={t("agent.automations.name")}>
                  <input
                    aria-label={t("agent.automations.name")}
                    value={draft.name}
                    onChange={(event) =>
                      setDraft((state) =>
                        state === null ? state : { ...state, name: event.target.value },
                      )
                    }
                    placeholder={t("agent.automations.namePlaceholder")}
                    className={inputClass}
                  />
                </Field>
                <Field label={t("agent.automations.preset")}>
                  <select
                    aria-label={t("agent.automations.preset")}
                    value={draft.presetId}
                    onChange={(event) =>
                      setDraft((state) =>
                        state === null
                          ? state
                          : { ...state, sessionId: "", presetId: event.target.value },
                      )
                    }
                    className={inputClass}
                  >
                    <option value="">{t("agent.automations.presetStandard")}</option>
                    {presetsQuery.data?.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name}
                      </option>
                    ))}
                  </select>
                </Field>

                <SessionBinding
                  preset={draft.presetId}
                  selected={draft.sessionId}
                  onChange={(sessionId) => setDraft({ ...draft, sessionId })}
                />
                {draft.kind === "schedule" ? (
                  <Field
                    label={t("agent.automations.time")}
                    hint={t("agent.automations.scheduleHint")}
                  >
                    <input
                      aria-label={t("agent.automations.time")}
                      type="time"
                      value={draft.time}
                      onChange={(event) =>
                        setDraft((state) =>
                          state === null ? state : { ...state, time: event.target.value },
                        )
                      }
                      className={inputClass}
                    />
                  </Field>
                ) : (
                  <>
                    <Field label={t("agent.automations.symbol")}>
                      <input
                        aria-label={t("agent.automations.symbol")}
                        value={draft.symbol}
                        onChange={(event) =>
                          setDraft((state) =>
                            state === null ? state : { ...state, symbol: event.target.value },
                          )
                        }
                        placeholder="600519.SH"
                        className={inputClass}
                      />
                    </Field>
                    <Field label={t("agent.automations.metric")}>
                      <select
                        aria-label={t("agent.automations.metric")}
                        value={draft.metric}
                        onChange={(event) =>
                          setDraft((state) =>
                            state === null
                              ? state
                              : { ...state, metric: event.target.value as Draft["metric"] },
                          )
                        }
                        className={inputClass}
                      >
                        <option value="price">{t("agent.automations.metric.price")}</option>
                        <option value="changePercent">
                          {t("agent.automations.metric.changePercent")}
                        </option>
                      </select>
                    </Field>
                    <Field
                      label={t("agent.automations.operator")}
                      hint={t("agent.automations.conditionHint")}
                    >
                      <div className="flex gap-2">
                        <select
                          aria-label={t("agent.automations.operator")}
                          value={draft.operator}
                          onChange={(event) =>
                            setDraft((state) =>
                              state === null
                                ? state
                                : { ...state, operator: event.target.value as Draft["operator"] },
                            )
                          }
                          className={cn(inputClass, "w-20")}
                        >
                          <option value="gte">≥</option>
                          <option value="lte">≤</option>
                        </select>
                        <input
                          aria-label={t("agent.automations.value")}
                          value={draft.value}
                          inputMode="decimal"
                          onChange={(event) =>
                            setDraft((state) =>
                              state === null ? state : { ...state, value: event.target.value },
                            )
                          }
                          className={cn(inputClass, "flex-1")}
                        />
                      </div>
                    </Field>
                  </>
                )}
              </div>

              <Field label={t("agent.automations.prompt")}>
                <textarea
                  aria-label={t("agent.automations.prompt")}
                  value={draft.prompt}
                  rows={3}
                  onChange={(event) =>
                    setDraft((state) =>
                      state === null ? state : { ...state, prompt: event.target.value },
                    )
                  }
                  placeholder={t("agent.automations.promptPlaceholder")}
                  className={cn(inputClass, "h-auto resize-y py-1.5")}
                />
              </Field>

              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setDraft(null);
                    setEditingId(null);
                  }}
                  disabled={busy}
                >
                  {t("agent.automations.cancel")}
                </Button>
                <Button size="sm" onClick={() => void save()} disabled={busy}>
                  {t("agent.automations.save")}
                </Button>
              </div>
            </Card>
          ) : null}

          <Card className="divide-y divide-border/60 p-0">
            {automationsQuery.isPending ? (
              <p className="px-3 py-6 text-center text-[11px] text-faint">…</p>
            ) : automationsQuery.isError ? null : automations.length === 0 ? (
              <div className="px-3 py-8 text-center">
                <CalendarClock className="mx-auto size-5 text-faint" />
                <p className="mt-2 text-[12px] text-foreground">
                  {t("agent.automations.emptyTitle")}
                </p>
                <p className="mt-1 text-[10px] text-muted">{t("agent.automations.emptyBody")}</p>
              </div>
            ) : (
              automations.map((automation) => (
                <div key={automation.id} className="flex flex-wrap items-start gap-2 px-3 py-2">
                  <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded border border-border/70 text-muted">
                    {automation.kind === "schedule" ? (
                      <CalendarClock className="size-3" />
                    ) : (
                      <Zap className="size-3" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[11px] font-medium text-foreground">
                        {automation.name}
                      </span>
                      <span className="rounded border border-border/70 px-1 py-0.5 text-[9px] text-faint">
                        {automation.kind === "schedule"
                          ? automation.schedule?.time
                          : automation.condition === null
                            ? ""
                            : `${automation.condition.symbol} ${
                                automation.condition.metric === "price" ? "price" : "chg%"
                              } ${automation.condition.operator === "gte" ? "≥" : "≤"} ${
                                automation.condition.value
                              }`}
                      </span>
                      <span
                        className={cn("text-[9px]", automation.enabled ? "text-up" : "text-faint")}
                      >
                        {automation.enabled
                          ? t("agent.automations.enabled")
                          : t("agent.automations.disabled")}
                      </span>
                      {automation.lastStatus !== null ? (
                        <span className={cn("text-[9px]", statusTone(automation.lastStatus))}>
                          {t(`agent.automations.status.${automation.lastStatus}`)}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-3 text-[9px] text-faint">
                      {automation.kind === "schedule" && automation.nextRunAt !== null ? (
                        <span>
                          {t("agent.automations.nextRun", {
                            time: formatDate(automation.nextRunAt, {
                              dateStyle: "medium",
                              timeStyle: "short",
                            }),
                          })}
                        </span>
                      ) : null}
                      <span>
                        {automation.lastRunAt === null
                          ? t("agent.automations.neverRun")
                          : t("agent.automations.lastRun", {
                              time: formatDate(automation.lastRunAt, {
                                dateStyle: "medium",
                                timeStyle: "short",
                              }),
                            })}
                      </span>
                      {automation.lastError !== null ? (
                        <span className="text-down">{automation.lastError}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={automation.enabled}
                      aria-label={automation.name}
                      onClick={() => void toggle(automation)}
                      className={cn(
                        "h-4 w-7 rounded-full border transition-colors",
                        automation.enabled
                          ? "border-up/50 bg-up/30"
                          : "border-border/70 bg-surface",
                      )}
                    >
                      <span
                        className={cn(
                          "block size-3 rounded-full bg-foreground/80 transition-transform",
                          automation.enabled ? "translate-x-3" : "translate-x-0.5",
                        )}
                      />
                    </button>
                    {automation.sessionId !== null ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openSession(automation.sessionId ?? "")}
                      >
                        {t("agent.automations.openSession")} · {automation.sessionId.slice(0, 6)}
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void runNow(automation)}
                      disabled={busy}
                    >
                      <Play className="mr-1 size-3" />
                      {t("agent.automations.runNow")}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => startEdit(automation)}>
                      <Pencil className="size-3" />
                      <span className="sr-only">{t("agent.automations.edit")}</span>
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void remove(automation)}>
                      <Trash2 className="size-3" />
                      <span className="sr-only">{t("agent.automations.delete")}</span>
                    </Button>
                  </div>
                </div>
              ))
            )}
          </Card>
        </>
      )}
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="block text-[10px] text-faint">
      <span className="mb-1 block">{label}</span>
      {children}
      {hint !== undefined ? (
        <span className="mt-0.5 block text-[9px] text-faint">{hint}</span>
      ) : null}
    </div>
  );
}

const inputClass =
  "h-7 w-full rounded border border-border/70 bg-surface px-1.5 text-[10px] text-foreground outline-none focus:border-border-strong";
