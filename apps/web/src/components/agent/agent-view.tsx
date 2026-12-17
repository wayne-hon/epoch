"use client";

import type { AgentEvent, AgentMessage, AssistantMessage } from "@epoch/agent";
import { ledgerName, teamPrefix } from "@epoch/agent/capabilities";
import { reduceLiveTools } from "@epoch/agent/live-tools";
import type { WorkspaceCommand } from "@epoch/agent/workspace";
import { Card, cn, Skeleton } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowLeft,
  BarChart3,
  BookOpen,
  CircleAlert,
  FlaskConical,
  ListFilter,
  PanelLeft,
  ScanSearch,
  Star,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AgentSession,
  type AgentSessionDetail,
  abortAgentSession,
  agentEventsUrl,
  createAgentSession,
  getAgentSession,
  type LiveToolRun,
  listAgentSessions,
  manageWorkspace,
  sendAgentMessage,
} from "@/lib/agent";
import { listAgentPresets } from "@/lib/agent-presets";
import { ApiClientError } from "@/lib/api";
import { localizeApiError } from "@/lib/api-error";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { usePageHeight } from "../layout/use-page-height";
import { AgentManageView } from "./agent-manage-view";
import { AutomationsView } from "./automations-view";
import { Composer } from "./composer";
import { MemoryView } from "./memory-view";
import { MessageList } from "./message-list";
import { type Panel, SessionSidebar } from "./session-sidebar";
import { TraceView } from "./trace-view";

const STORAGE_KEY = "epoch.agent.session";
const SUGGESTIONS = [
  ["agent.discovery.ask", ScanSearch],
  ["agent.suggestion.screen", ListFilter],
  ["kb.example", BookOpen],
  ["agent.suggestion.briefing", Activity],
  ["agent.suggestion.technicals", BarChart3],
  ["agent.suggestion.backtest", FlaskConical],
  ["agent.suggestion.watchlist", Star],
] as const;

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
  } finally {
    bootstrapPromise = null;
  }
}

interface SnapshotPayload {
  seq: number;
  streaming?: AssistantMessage;
  liveRuns?: Record<string, LiveToolRun>;
  session: AgentSession;
  messages: AgentMessage[];
}

export function AgentView({ variant = "page" }: { variant?: "page" | "dock" }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const height = usePageHeight(variant === "page" ? 0 : null);
  const [session, setSession] = useState<AgentSessionDetail | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [streaming, setStreaming] = useState<AssistantMessage | null>(null);
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveToolRun>>({});
  const [running, setRunning] = useState(false);
  const [ready, setReady] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const selectionRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [tab, setTab] = useState<"chat" | "trace" | "memory">("chat");
  const tools = session?.enabledTools ?? [];
  const memory = tools.includes("research_memory");
  const activeTab = tab === "memory" && !memory ? "chat" : tab;
  const [panel, setPanel] = useState<Panel>("chat");
  const [drawer, setDrawer] = useState(false);
  const [managing, setManaging] = useState(false);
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
      setDisconnected(false);
      sendingRef.current = false;
      setSending(false);
      stickRef.current = true;
      let seq = -1;

      const source = new EventSource(agentEventsUrl(id), { withCredentials: true });
      esRef.current = source;

      source.onerror = () => {
        if (esRef.current !== source) return;
        setReady(false);
        setDisconnected(source.readyState === EventSource.CLOSED);
      };

      source.addEventListener("snapshot", (raw) => {
        if (esRef.current !== source) return;
        const payload = JSON.parse((raw as MessageEvent).data) as SnapshotPayload;
        setSession({ ...payload.session, messages: payload.messages });
        setMessages(payload.messages);
        setRunning(payload.session.running);
        seq = payload.seq;
        setStreaming(payload.streaming ?? null);
        setLiveRuns(payload.liveRuns ?? {});
        setDisconnected(false);
        setReady(true);
        setError(null);
      });

      source.onmessage = (raw) => {
        if (esRef.current !== source) return;
        const event = JSON.parse(raw.data) as AgentEvent & { seq: number };
        if (event.seq <= seq) return;
        seq = event.seq;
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
    const selection = ++selectionRef.current;
    const linked =
      variant === "page" ? new URLSearchParams(window.location.search).get("session") : null;
    const initial =
      linked && /^[a-zA-Z0-9_-]{1,128}$/.test(linked)
        ? getAgentSession(linked)
        : bootstrapSession();
    initial
      .then((detail) => {
        if (selection !== selectionRef.current) return;
        setSession(detail);
        setMessages(detail.messages);
        setRunning(detail.running);
        openStream(detail.id);
      })
      .catch((cause: unknown) => {
        if (selection !== selectionRef.current) return;
        setError(localizeApiError(cause, t).message);
      });

    return () => {
      selectionRef.current++;
      esRef.current?.close();
      esRef.current = null;
    };
  }, [openStream, t, variant]);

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

  const sessions = sessionsQuery.data?.sessions ?? [];
  const models = [
    ...new Set([...(sessionsQuery.data?.models ?? []), ...(session ? [session.model] : [])]),
  ];
  async function activate(load: () => Promise<AgentSessionDetail>) {
    const selection = ++selectionRef.current;
    try {
      const detail = await load();
      if (selection !== selectionRef.current) return;
      window.localStorage.setItem(STORAGE_KEY, detail.id);
      if (variant === "page") {
        const url = new URL(window.location.href);
        if (url.searchParams.has("session")) {
          url.searchParams.set("session", detail.id);
          window.history.replaceState(window.history.state, "", url);
        }
      }
      setInput("");
      setNotice(null);
      setError(null);
      setSession(detail);
      setPanel("chat");
      setDrawer(false);
      setTab("chat");
      setMessages(detail.messages);
      setRunning(detail.running);
      setStreaming(null);
      setLiveRuns({});
      openStream(detail.id);
    } catch (cause) {
      if (selection === selectionRef.current) setError(localizeApiError(cause, t).message);
    }
  }
  function newSession(workspaceId: string | null = session?.workspaceId ?? null) {
    return activate(async () => {
      const created = await createAgentSession(
        presetId === "standard" ? undefined : presetId,
        workspaceId,
      );
      void queryClient.invalidateQueries({ queryKey: ["agent-sessions"] });
      return { ...created, messages: [] };
    });
  }
  function selectSession(id: string) {
    if (id === session?.id) {
      selectionRef.current++;
      setPanel("chat");
      setDrawer(false);
      return;
    }
    return activate(() => getAgentSession(id));
  }
  async function manage(command: WorkspaceCommand, id = session?.id) {
    if (!id || managing || (id === session?.id && (running || sending))) return;
    const seq = selectionRef.current;
    setManaging(true);
    setError(null);
    try {
      const updated = await manageWorkspace(id, command);
      queryClient.setQueryData<Awaited<ReturnType<typeof listAgentSessions>>>(
        ["agent-sessions"],
        (prev) => {
          if (!prev || (updated && updated.id !== id)) return prev;
          return {
            ...prev,
            sessions: prev.sessions.flatMap((item) =>
              item.id !== id ? [item] : updated ? [updated] : [],
            ),
          };
        },
      );
      void queryClient.invalidateQueries({ queryKey: ["agent-sessions"] });
      if (seq !== selectionRef.current) return;
      if (!updated && session?.id !== id) return;
      if (!updated) {
        esRef.current?.close();
        esRef.current = null;
        window.localStorage.removeItem(STORAGE_KEY);
        setReady(false);
        setSession(null);
        setMessages([]);
        setPanel("chat");
        setInput("");
        const fresh = await sessionsQuery.refetch();
        if (seq !== selectionRef.current) return;
        const remaining = (fresh.data?.sessions ?? sessions).filter(
          (item) => item.id !== id && !item.archived,
        );
        const next =
          remaining.find((item) => item.workspaceId === session?.workspaceId) ?? remaining[0];
        await (next ? selectSession(next.id) : newSession());
      } else if (updated.id !== id) await selectSession(updated.id);
      else setSession((current) => (current?.id === id ? { ...current, ...updated } : current));
    } catch (cause) {
      if (seq === selectionRef.current) setError(localizeApiError(cause, t).message);
    } finally {
      setManaging(false);
    }
  }

  async function send(text?: string, followUp = false) {
    const content = (text ?? input).trim();
    if (!content || !session || session.archived || managing || !ready || sendingRef.current)
      return;
    const source = esRef.current;
    const mode = running ? (followUp ? "followUp" : "steer") : "prompt";
    sendingRef.current = true;
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      await sendAgentMessage(session.id, content, mode);
      void queryClient.invalidateQueries({ queryKey: ["agent-sessions"] });
      if (esRef.current !== source) return;
      if (text === undefined) setInput((draft) => (draft === input ? "" : draft));
      // Only SSE owns run state: agent_end can arrive before the POST resolves.
      if (mode !== "prompt")
        setNotice(t(mode === "steer" ? "agent.steeringQueued" : "agent.followUpQueued"));
    } catch (cause) {
      if (esRef.current !== source) return;
      if (cause instanceof ApiClientError && cause.status === 409) openStream(session.id);
      setError(localizeApiError(cause, t).message);
    } finally {
      if (esRef.current === source) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }

  async function stop() {
    if (!session) return;
    const source = esRef.current;
    try {
      await abortAgentSession(session.id);
    } catch (cause) {
      if (esRef.current === source) setError(localizeApiError(cause, t).message);
    }
  }

  const visibleMessages = messages.filter(
    (message) => message.role !== "system" && message.role !== "toolResult",
  );
  return (
    <div
      style={height !== null ? { height } : undefined}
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
            onClick={() => (session ? openStream(session.id) : window.location.reload())}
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
            ? "grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)] gap-1.5"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        <SessionSidebar
          dock={variant === "dock"}
          drawer={drawer}
          onClose={() => setDrawer(false)}
          folders={sessionsQuery.data?.workspaces ?? []}
          sessions={sessions}
          current={session}
          loading={sessionsQuery.isPending}
          busy={managing}
          activeBusy={running || sending}
          onNew={newSession}
          onSelect={selectSession}
          onManage={manage}
          presets={presetsQuery.data ?? []}
          presetId={presetId}
          onPreset={setPresetId}
          activePanel={panel}
          onPanel={(value) => {
            setPanel(value);
            setDrawer(false);
          }}
        />

        <Card className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden p-0">
          {panel === "chat" ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
                <button
                  type="button"
                  className={cn(
                    "rounded p-1 text-muted hover:bg-panel",
                    variant === "page" && "lg:hidden",
                  )}
                  onClick={() => setDrawer(true)}
                  aria-label={t("agent.workspace")}
                >
                  <PanelLeft className="size-4" />
                </button>
                <div
                  role="tablist"
                  aria-label={t("agent.title")}
                  className="flex items-center gap-0.5 rounded-md border border-border/70 bg-surface/60 p-0.5"
                >
                  {(["chat", "trace", "memory"] as const)
                    .filter((value) => value !== "memory" || memory)
                    .map((value) => (
                      <button
                        key={value}
                        type="button"
                        role="tab"
                        aria-selected={activeTab === value}
                        onClick={() => setTab(value)}
                        className={cn(
                          "rounded px-2 py-0.5 text-[10px] font-medium transition-colors",
                          activeTab === value
                            ? "bg-panel text-foreground shadow-sm"
                            : "text-muted hover:text-foreground",
                        )}
                      >
                        {t(
                          value === "memory"
                            ? "agent.memory"
                            : value === "chat"
                              ? "agent.tabs.chat"
                              : "agent.tabs.trace",
                        )}
                      </button>
                    ))}
                </div>

                {tools.includes(ledgerName) && (
                  <details key={session?.id} className="relative shrink-0 text-[11px]">
                    <summary className="cursor-pointer rounded px-2 py-1 text-muted hover:bg-panel">
                      {t("agent.tool.ledger")}
                    </summary>
                    <div className="absolute right-0 top-full z-30 w-56 space-y-1 rounded-md border border-border bg-surface p-2 shadow-lg">
                      <p className="mb-2 text-muted">{t("agent.ledger.hint")}</p>
                      {(["freeze", "review", "history"] as const).map((action) => (
                        <button
                          type="button"
                          key={action}
                          className="block w-full rounded px-2 py-1 text-left hover:bg-panel disabled:opacity-50"
                          disabled={
                            !!input.trim() || !ready || running || sending || session?.archived
                          }
                          onClick={(e) => {
                            setTab("chat");
                            setInput(t(`agent.ledger.${action}Template`));
                            e.currentTarget.closest("details")?.removeAttribute("open");
                          }}
                        >
                          {t(`agent.ledger.${action}`)}
                        </button>
                      ))}
                    </div>
                  </details>
                )}
                {(
                  [
                    ["team_collaborate", "agent.collaborate"],
                    ["team_review", "agent.teamAction"],
                  ] as const
                ).map(
                  ([name, label]) =>
                    tools.includes(name) && (
                      <button
                        key={name}
                        type="button"
                        disabled={!ready || running || sending || session?.archived}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[11px] text-muted hover:bg-panel disabled:opacity-50"
                        onClick={() => {
                          setTab("chat");
                          const prefix = `${t(label)}：`;
                          setInput((current) => prefix + current.replace(teamPrefix, ""));
                        }}
                      >
                        <Users className="size-3.5" />
                        {t(label)}
                      </button>
                    ),
                )}
                <span className="ml-auto truncate text-[11px] text-muted">
                  {session?.title && session.title !== "New analysis" ? session.title : ""}
                </span>
              </div>
              {activeTab === "memory" ? (
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {session && (
                    <MemoryView
                      key={session.id}
                      sessionId={session.id}
                      settings={() => setPanel("settings")}
                    />
                  )}
                </div>
              ) : activeTab === "chat" ? (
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
                    {!session ? (
                      <div className="space-y-3">
                        <Skeleton className="h-12 w-2/3" />
                        <Skeleton className="h-20 w-full" />
                      </div>
                    ) : visibleMessages.length === 0 && !streaming ? (
                      <EmptyState
                        tools={tools}
                        disabled={!ready || sending || running || session.archived}
                        onAsk={(prompt) => void send(prompt)}
                      />
                    ) : (
                      <MessageList
                        tools={tools}
                        messages={messages}
                        streaming={streaming}
                        liveRuns={liveRuns}
                        onAnswer={
                          ready && !running && !sending && !session.archived
                            ? (answer) => void send(answer)
                            : undefined
                        }
                      />
                    )}
                  </div>

                  {disconnected ? (
                    <div
                      className="flex items-center justify-between gap-2 bg-down/10 px-3 py-1.5 text-xs text-down"
                      role="alert"
                    >
                      {t("agent.connectionClosed")}
                      <button
                        type="button"
                        className="shrink-0 underline"
                        onClick={() => session && openStream(session.id)}
                      >
                        {t("agent.errorRetry")}
                      </button>
                    </div>
                  ) : null}
                  {session?.archived ? (
                    <p className="border-t border-border py-3 text-center text-xs text-muted">
                      {t("agent.archiveHint")}
                    </p>
                  ) : (
                    <Composer
                      session={session}
                      models={models}
                      onConfigure={manage}
                      sending={sending}
                      onFollowUp={() => void send(undefined, true)}
                      activeTools={
                        Object.values(liveRuns).filter((run) => run.status === "running").length
                      }
                      disconnected={disconnected}
                      value={input}
                      onChange={setInput}
                      onSend={() => void send()}
                      onStop={() => void stop()}
                      running={running}
                      disabled={!ready || !session || managing}
                      notice={notice}
                    />
                  )}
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
                    onOpenSession={(id) => {
                      setPanel("chat");
                      void selectSession(id);
                    }}
                  />
                ) : (
                  <AgentManageView />
                )}
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

const suggestionTools: Record<(typeof SUGGESTIONS)[number][0], string> = {
  "agent.discovery.ask": "discover_market",
  "agent.suggestion.screen": "screen_market",
  "kb.example": "search_knowledge",
  "agent.suggestion.briefing": "get_market_overview",
  "agent.suggestion.technicals": "get_indicators",
  "agent.suggestion.backtest": "run_backtest",
  "agent.suggestion.watchlist": "get_watchlist",
};
function EmptyState({
  onAsk,
  disabled,
  tools,
}: {
  tools: string[];
  disabled: boolean;
  onAsk: (prompt: string) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="mx-auto flex min-h-full max-w-2xl flex-col justify-center gap-3 py-5">
      <div>
        <p className="mb-1 text-xs font-medium text-accent">{t("agent.eyebrow")}</p>
        <h2 className="text-lg font-semibold tracking-tight">{t("agent.emptyTitle")}</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted">{t("agent.emptyBody")}</p>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,230px),1fr))] gap-2">
        {SUGGESTIONS.filter(([key]) => tools.includes(suggestionTools[key])).map(([key, Icon]) => {
          const suggestion = t(key);
          return (
            <button
              key={key}
              type="button"
              onClick={() => onAsk(suggestion)}
              disabled={disabled}
              className="flex items-center gap-2.5 rounded-lg border border-border/80 bg-panel/30 px-3 py-3 text-left text-xs text-foreground transition-colors hover:border-accent/50 hover:bg-accent/5 disabled:opacity-50"
            >
              <Icon className="size-4 shrink-0 text-accent" />
              {suggestion}
            </button>
          );
        })}
      </div>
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
      setters.setToolRuns({});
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
    case "tool_execution_update":
    case "tool_execution_end":
      setters.setToolRuns((previous) => reduceLiveTools(previous, event));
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
      setters.setToolRuns({});
      break;
    case "turn_start":
      break;
  }
}
