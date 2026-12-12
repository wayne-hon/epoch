"use client";

import type { AgentEvent, AgentMessage, AssistantMessage } from "@epoch/agent";
import { Button, Card, cn, Skeleton } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarClock, CircleAlert, Minimize2, Plus, Settings2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AgentSession,
  type AgentSessionDetail,
  abortAgentSession,
  agentEventsUrl,
  compactAgentSession,
  createAgentSession,
  getAgentSession,
  type LiveToolRun,
  listAgentSessions,
  sendAgentMessage,
} from "@/lib/agent";
import { createAgentSessionWithPreset, listAgentPresets } from "@/lib/agent-presets";
import { ApiClientError } from "@/lib/api";
import { localizeApiError } from "@/lib/api-error";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { AgentManageView } from "./agent-manage-view";
import { AutomationsView } from "./automations-view";
import { Composer } from "./composer";
import { MessageList } from "./message-list";
import { SessionSidebar } from "./session-sidebar";
import { TraceView } from "./trace-view";

const STORAGE_KEY = "epoch.agent.session";
const SUGGESTION_KEYS: TranslationKey[] = [
  "agent.suggestion.briefing",
  "agent.suggestion.technicals",
  "agent.suggestion.backtest",
  "agent.suggestion.watchlist",
];

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

let bootstrapPromise: Promise<AgentSessionDetail> | null = null;

async function bootstrapSession(): Promise<AgentSessionDetail> {
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = (async () => {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) {
      try {
        return await getAgentSession(stored);
      } catch (error) {
        // Keep the pointer on transient failures; a stale/foreign id is the
        // only case where starting over is correct.
        if (error instanceof ApiClientError && (error.status === 404 || error.status === 403)) {
          window.localStorage.removeItem(STORAGE_KEY);
        } else {
          throw error;
        }
      }
    }
    const created = await createAgentSession();
    window.localStorage.setItem(STORAGE_KEY, created.id);
    return { ...created, messages: [] };
  })();

  try {
    return await bootstrapPromise;
  } catch (error) {
    bootstrapPromise = null;
    throw error;
  }
}

interface SnapshotPayload {
  session: AgentSession;
  messages: AgentMessage[];
}

export function AgentView({ variant = "page" }: { variant?: "page" | "dock" }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [session, setSession] = useState<AgentSessionDetail | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [streaming, setStreaming] = useState<AssistantMessage | null>(null);
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveToolRun>>({});
  const [running, setRunning] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [tab, setTab] = useState<"chat" | "trace">("chat");
  const [panel, setPanel] = useState<"chat" | "automations" | "settings">("chat");
  const [presetId, setPresetId] = useState("standard");
  const presetsQuery = useQuery({ queryKey: ["agent-presets"], queryFn: listAgentPresets });

  const esRef = useRef<EventSource | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const sessionsQuery = useQuery({
    queryKey: ["agent-sessions"],
    queryFn: listAgentSessions,
    staleTime: 20_000,
    retry: false,
  });

  const openStream = useCallback(
    (id: string) => {
      esRef.current?.close();
      setReady(false);
      setStreaming(null);
      setLiveRuns({});

      const source = new EventSource(agentEventsUrl(id), { withCredentials: true });
      esRef.current = source;

      source.onerror = () => {
        if (source.readyState === EventSource.CLOSED) setError(t("agent.connectionClosed"));
      };

      source.addEventListener("snapshot", (raw) => {
        const payload = JSON.parse((raw as MessageEvent).data) as SnapshotPayload;
        setSession({ ...payload.session, messages: payload.messages });
        setMessages(payload.messages);
        setRunning(payload.session.running);
        setStreaming(null);
        setReady(true);
        setError(null);
      });

      source.onmessage = (raw) => {
        const event = JSON.parse(raw.data) as AgentEvent;
        applyEvent(event, t, {
          setMessages,
          setStreaming,
          setRunning,
          setToolRuns: setLiveRuns,
          setNotice,
          setSession,
        });
      };
    },
    [t],
  );

  useEffect(() => {
    let cancelled = false;
    bootstrapSession()
      .then((detail) => {
        if (cancelled) return;
        setSession(detail);
        setMessages(detail.messages);
        setRunning(detail.running);
        openStream(detail.id);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(localizeApiError(cause, t).message);
      });

    return () => {
      cancelled = true;
      esRef.current?.close();
    };
  }, [openStream, t]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4_000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !stickRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [messages, streaming, liveRuns]);

  async function newSession() {
    try {
      if (session && running) await abortAgentSession(session.id).catch(() => {});
      const created = (await createAgentSessionWithPreset(
        presetId === "standard" ? null : presetId,
      )) as AgentSession;
      window.localStorage.setItem(STORAGE_KEY, created.id);
      bootstrapPromise = null;
      esRef.current?.close();
      setSession({ ...created, messages: [] });
      setPanel("chat");
      setMessages([]);
      setStreaming(null);
      setLiveRuns({});
      setRunning(false);
      setNotice(null);
      setError(null);
      openStream(created.id);
      await queryClient.invalidateQueries({ queryKey: ["agent-sessions"] });
    } catch (cause) {
      setError(localizeApiError(cause, t).message);
    }
  }

  async function selectSession(id: string) {
    if (id === session?.id) return;
    try {
      const detail = await getAgentSession(id);
      window.localStorage.setItem(STORAGE_KEY, id);
      bootstrapPromise = null;
      esRef.current?.close();
      setSession(detail);
      setPanel("chat");
      setMessages(detail.messages);
      setRunning(detail.running);
      setStreaming(null);
      setLiveRuns({});
      setError(null);
      openStream(id);
    } catch (cause) {
      setError(localizeApiError(cause, t).message);
    }
  }

  async function send(text?: string) {
    const content = (text ?? input).trim();
    if (!content || !session || !ready) return;
    const mode = running ? "steer" : "prompt";
    setError(null);
    setNotice(null);

    try {
      await sendAgentMessage(session.id, content, mode);
      setInput("");
      if (mode === "prompt") setRunning(true);
      else setNotice(t("agent.steeringQueued"));
      void queryClient.invalidateQueries({ queryKey: ["agent-sessions"] });
    } catch (cause) {
      setError(localizeApiError(cause, t).message);
      if (cause instanceof ApiClientError && cause.status === 409) {
        try {
          const detail = await getAgentSession(session.id);
          setRunning(detail.running);
          setMessages(detail.messages);
        } catch {
          // Keep the original error.
        }
      }
    }
  }

  async function stop() {
    if (!session) return;
    try {
      await abortAgentSession(session.id);
      setRunning(false);
      setStreaming(null);
    } catch (cause) {
      setError(localizeApiError(cause, t).message);
    }
  }

  async function compact() {
    if (!session || running) return;
    try {
      const result = await compactAgentSession(session.id);
      setNotice(result.compacted ? t("agent.compacted") : t("agent.nothingToCompact"));
    } catch (cause) {
      setError(localizeApiError(cause, t).message);
    }
  }

  const visibleMessages = messages.filter(
    (message) => message.role !== "system" && message.role !== "toolResult",
  );
  return (
    <div
      className={
        variant === "page"
          ? "flex h-[calc(100dvh-93px)] min-h-0 flex-col gap-1.5 overflow-hidden p-1.5 min-[1366px]:h-[calc(100dvh-57px)]"
          : "flex h-full min-h-0 flex-col gap-1.5 p-1.5"
      }
    >
      {error ? (
        <div className="flex shrink-0 items-start gap-2 rounded border border-down/25 bg-down/10 px-2 py-1 text-[10px] text-down">
          <CircleAlert className="mt-0.5 size-3 shrink-0" />
          <span className="flex-1">{error}</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded border border-down/30 px-1 py-0.5 text-[9px] transition-colors hover:bg-down/15"
          >
            {t("agent.errorRetry")}
          </button>
          <button type="button" onClick={() => setError(null)} aria-label={t("agent.errorDismiss")}>
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      <div
        className={
          variant === "page"
            ? "grid min-h-0 flex-1 grid-cols-[200px_minmax(0,1fr)] gap-1.5"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {variant === "page" ? (
          <SessionSidebar
            className="hidden lg:flex"
            sessions={sessionsQuery.data ?? []}
            current={session}
            loading={sessionsQuery.isPending}
            onNew={() => void newSession()}
            onSelect={(id) => void selectSession(id)}
            activePanel={panel}
            onOpenAutomations={() => setPanel("automations")}
            onOpenSettings={() => setPanel("settings")}
          />
        ) : null}

        <Card className="flex h-full min-h-0 flex-col overflow-hidden p-0">
          {panel === "chat" ? (
            <>
              <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2 py-1">
                <div
                  role="tablist"
                  aria-label={t("agent.title")}
                  className="flex items-center gap-0.5 rounded-md border border-border/70 bg-surface/60 p-0.5"
                >
                  {(["chat", "trace"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={tab === value}
                      onClick={() => setTab(value)}
                      className={cn(
                        "rounded px-2 py-0.5 text-[10px] font-medium transition-colors",
                        tab === value
                          ? "bg-panel text-foreground shadow-sm"
                          : "text-muted hover:text-foreground",
                      )}
                    >
                      {t(value === "chat" ? "agent.tabs.chat" : "agent.tabs.trace")}
                    </button>
                  ))}
                </div>

                <select
                  value={presetId}
                  onChange={(event) => setPresetId(event.target.value)}
                  aria-label={t("agent.preset.mode")}
                  className="h-5 rounded border border-border/70 bg-surface px-1 text-[9px] text-foreground"
                >
                  {presetsQuery.data?.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => setPanel("automations")}
                  aria-label={t("agent.automations.title")}
                  title={t("agent.automations.title")}
                  className="grid size-5 place-items-center rounded border border-border/70 text-muted transition-colors hover:text-foreground lg:hidden"
                >
                  <CalendarClock className="size-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setPanel("settings")}
                  aria-label={t("agent.settings")}
                  title={t("agent.settings")}
                  className="grid size-5 place-items-center rounded border border-border/70 text-muted transition-colors hover:text-foreground lg:hidden"
                >
                  <Settings2 className="size-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void newSession()}
                  aria-label={t("agent.new")}
                  title={t("agent.new")}
                  className="grid size-5 place-items-center rounded border border-border/70 text-muted transition-colors hover:text-foreground"
                >
                  <Plus className="size-2.5" />
                </button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void compact()}
                  disabled={!ready || running || visibleMessages.length < 3}
                  aria-label={t("agent.compactTitle")}
                  title={t("agent.compactTitle")}
                >
                  <Minimize2 className="size-3" />
                </Button>

                <span className="ml-auto truncate text-[9px] text-faint">
                  {session?.title && session.title !== "New analysis" ? session.title : ""}
                </span>
              </div>
              {tab === "chat" ? (
                <>
                  <div
                    ref={scrollRef}
                    onScroll={() => {
                      const element = scrollRef.current;
                      if (!element) return;
                      stickRef.current =
                        element.scrollHeight - element.scrollTop - element.clientHeight < 80;
                    }}
                    className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
                  >
                    {!ready ? (
                      <div className="space-y-3">
                        <Skeleton className="h-12 w-2/3" />
                        <Skeleton className="h-20 w-full" />
                      </div>
                    ) : visibleMessages.length === 0 && !streaming ? (
                      <EmptyState onAsk={(prompt) => void send(prompt)} />
                    ) : (
                      <MessageList messages={messages} streaming={streaming} liveRuns={liveRuns} />
                    )}
                  </div>

                  <Composer
                    value={input}
                    onChange={setInput}
                    onSend={() => void send()}
                    onStop={() => void stop()}
                    running={running}
                    disabled={!ready || !session}
                    notice={notice}
                  />
                </>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col">
                  <TraceView messages={messages} liveRuns={liveRuns} streaming={streaming} />
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flex shrink-0 items-center border-b border-border/60 px-2 py-1">
                <button
                  type="button"
                  onClick={() => setPanel("chat")}
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10px] text-muted transition-colors hover:text-foreground"
                >
                  <ArrowLeft className="size-3" />
                  {t("agent.panels.back")}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {panel === "automations" ? (
                  <AutomationsView
                    embedded
                    onOpenSession={(id) => {
                      setPanel("chat");
                      void selectSession(id);
                    }}
                  />
                ) : (
                  <AgentManageView embedded />
                )}
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

function EmptyState({ onAsk }: { onAsk: (prompt: string) => void }) {
  const { t } = useI18n();

  return (
    <div className="flex flex-wrap items-center gap-1.5 py-2">
      {SUGGESTION_KEYS.map((key) => {
        const suggestion = t(key);
        return (
          <button
            key={key}
            type="button"
            onClick={() => onAsk(suggestion)}
            className="rounded-full border border-border/80 bg-panel/30 px-2.5 py-1 text-[10px] text-muted transition-colors hover:border-accent/40 hover:text-foreground"
          >
            {suggestion}
          </button>
        );
      })}
    </div>
  );
}

function applyEvent(
  event: AgentEvent,
  t: Translate,
  setters: {
    setMessages: React.Dispatch<React.SetStateAction<AgentMessage[]>>;
    setStreaming: React.Dispatch<React.SetStateAction<AssistantMessage | null>>;
    setRunning: React.Dispatch<React.SetStateAction<boolean>>;
    setToolRuns: React.Dispatch<React.SetStateAction<Record<string, LiveToolRun>>>;
    setNotice: React.Dispatch<React.SetStateAction<string | null>>;
    setSession: React.Dispatch<React.SetStateAction<AgentSessionDetail | null>>;
  },
): void {
  const append = (message: AgentMessage) => {
    setters.setMessages((previous) =>
      previous.some((item) => item.id === message.id) ? previous : [...previous, message],
    );
  };

  switch (event.type) {
    case "agent_start":
      setters.setRunning(true);
      break;
    case "agent_end":
      setters.setRunning(false);
      setters.setStreaming(null);
      break;
    case "message_start":
      if (event.message.role === "assistant") setters.setStreaming(event.message);
      break;
    case "message_update":
      setters.setStreaming(event.message);
      break;
    case "message_end":
      if (event.message.role === "assistant") setters.setStreaming(null);
      append(event.message);
      if (event.message.role === "user") {
        const content = event.message.content;
        setters.setSession((previous) =>
          previous && previous.title === "New analysis"
            ? { ...previous, title: content.slice(0, 60) }
            : previous,
        );
      }
      break;
    case "tool_execution_start":
      setters.setToolRuns((previous) => ({
        ...previous,
        [event.toolCallId]: {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          status: "running",
        },
      }));
      break;
    case "tool_execution_update":
      setters.setToolRuns((previous) => {
        const current = previous[event.toolCallId];
        if (!current) return previous;
        return {
          ...previous,
          [event.toolCallId]: {
            ...current,
            content: event.partialResult.content ?? current.content,
            details: event.partialResult.details ?? current.details,
          },
        };
      });
      break;
    case "tool_execution_end":
      setters.setToolRuns((previous) => {
        const current = previous[event.toolCallId];
        if (!current) return previous;
        return {
          ...previous,
          [event.toolCallId]: {
            ...current,
            status: event.isError ? "error" : "done",
            content: event.result.content,
            details: event.result.details,
            durationMs: event.durationMs,
          },
        };
      });
      break;
    case "compaction_start":
      setters.setNotice(t("agent.compacting"));
      break;
    case "compaction_end":
      setters.setMessages(event.messages);
      setters.setStreaming(null);
      setters.setNotice(t("agent.compacted"));
      break;
    case "turn_end":
    case "turn_start":
      break;
  }
}
