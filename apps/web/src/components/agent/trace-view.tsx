"use client";

import type { AgentMessage, AssistantMessage } from "@epoch/agent";
import { Badge, cn } from "@epoch/ui";
import { Search } from "lucide-react";
import { Fragment, useMemo, useRef, useState } from "react";
import type { LiveToolRun } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";
import { CollaborationView } from "./collaboration";
import { ReportView } from "./report-view";
import { buildTrace, type TraceItem, type TraceKind, traceCounts, traceLane } from "./trace-model";

const KIND_CLASS: Record<TraceKind, string> = {
  system: "text-faint",
  summary: "text-muted",
  user: "text-accent",
  assistant: "text-foreground",
  thinking: "text-muted",
  toolCall: "text-warning",
  toolResult: "text-up",
  error: "text-down",
};

export function TraceView({
  messages,
  liveRuns,
  streaming,
}: {
  messages: readonly AgentMessage[];
  liveRuns: Record<string, LiveToolRun>;
  streaming: AssistantMessage | null;
}) {
  const { t, locale } = useI18n();
  const items = useMemo(
    () => buildTrace(messages, liveRuns, streaming),
    [messages, liveRuns, streaming],
  );
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const marks = useRef(new Map<string, HTMLButtonElement>());
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    return term
      ? items.filter((item) =>
          [
            item.title,
            item.kind,
            item.model,
            item.content,
            item.text,
            t(`agent.trace.${item.kind}`),
            JSON.stringify(item.args),
            JSON.stringify(item.details),
          ].some((value) => value?.toLowerCase().includes(term)),
        )
      : items;
  }, [items, query, t]);
  const counts = traceCounts(visible);
  const colors = ["bg-emerald-500", "bg-violet-400", "bg-amber-500"];
  function select(item: TraceItem, fromBar: boolean) {
    setSelected((prev) => (!fromBar && prev === item.id ? null : item.id));
    const target = (fromBar ? rows : marks).current.get(item.id);
    requestAnimationFrame(() =>
      target?.scrollIntoView({ block: fromBar ? "start" : "nearest", inline: "nearest" }),
    );
  }
  return (
    <div className="motion-enter flex min-h-0 min-w-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2 text-[11px] text-muted">
        <span className="font-medium text-foreground">
          {t("agent.trace.title")} · {counts.total}
        </span>
        <span>{t("agent.trace.tools", { count: counts.toolCalls })}</span>
        {counts.errors ? (
          <span className="text-down">{t("agent.trace.errors", { count: counts.errors })}</span>
        ) : null}
        <label className="ml-auto flex min-w-0 items-center gap-1 rounded border border-border bg-background px-2">
          <Search className="size-3" />
          <input
            type="search"
            aria-label={t("agent.traceSearch")}
            placeholder={t("agent.traceSearch")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(null);
            }}
            className="h-6 w-44 min-w-0 bg-transparent outline-none"
          />
        </label>
      </div>
      <section
        className="flex shrink-0 gap-2 border-b border-border bg-panel/20 px-3 py-2"
        aria-label={t("agent.traceOrder")}
      >
        <div className="grid shrink-0 grid-rows-3 text-[10px] text-muted">
          {(["agent.userLane", "agent.model", "agent.toolLane"] as const).map((key, i) => (
            <span key={key} className="flex h-5 items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", colors[i])} />
              {t(key)}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:thin]">
          <div
            className="relative flex h-[60px] min-w-full items-stretch"
            style={{ width: `${visible.length * 12}px` }}
          >
            {[10, 30, 50].map((top) => (
              <div
                key={top}
                className="pointer-events-none absolute inset-x-0 border-t border-border/80"
                style={{ top }}
              />
            ))}
            {visible.map((item) => {
              const lane = traceLane[item.kind];
              const label = `${formatClock(item.at, locale)} · ${t(`agent.trace.${item.kind}`)} · ${item.title}`;
              return (
                <button
                  key={item.id}
                  type="button"
                  ref={(el) => {
                    if (el) marks.current.set(item.id, el);
                    else marks.current.delete(item.id);
                  }}
                  aria-label={label}
                  title={label}
                  aria-pressed={item.id === selected}
                  onClick={() => select(item, true)}
                  className="relative min-w-3 max-w-12 flex-1 hover:bg-panel aria-pressed:bg-accent/10"
                >
                  <span
                    style={{ top: 5 + (lane - 1) * 20 }}
                    className={cn(
                      "absolute inset-x-px h-2.5 rounded-sm",
                      colors[lane - 1],
                      item.status === "error" && "bg-down",
                      item.status === "running" && "animate-pulse",
                      item.id === selected && "ring-1 ring-foreground",
                    )}
                  />
                </button>
              );
            })}
          </div>
        </div>
      </section>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!visible.length ? (
          <p className="p-5 text-center text-muted">{t("agent.trace.empty")}</p>
        ) : null}
        {visible.map((item) => {
          const expanded = item.id === selected;
          const summary =
            item.kind === "toolCall"
              ? JSON.stringify(item.args)
              : item.kind === "toolResult"
                ? item.content
                : item.title;
          return (
            <Fragment key={item.id}>
              <button
                type="button"
                ref={(el) => {
                  if (el) rows.current.set(item.id, el);
                  else rows.current.delete(item.id);
                }}
                aria-expanded={expanded}
                onClick={() => select(item, false)}
                className="flex w-full min-w-0 items-center gap-2 border-b border-border/50 px-3 py-2 text-left hover:bg-panel/50 aria-expanded:bg-panel/80"
              >
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    colors[traceLane[item.kind] - 1],
                    item.status === "error" && "bg-down",
                  )}
                />
                <time className="num shrink-0 text-[10px] text-faint">
                  {formatClock(item.at, locale)}
                </time>
                <span className={cn("shrink-0 text-[11px] font-medium", KIND_CLASS[item.kind])}>
                  {t(`agent.trace.${item.kind}`)}
                </span>
                {item.toolName ? (
                  <code className="max-w-[34%] truncate text-[11px]">{item.toolName}</code>
                ) : null}
                <span className="min-w-0 flex-1 truncate text-muted">{summary}</span>
                {item.durationMs !== undefined ? (
                  <span className="num text-[10px] text-faint">{item.durationMs}ms</span>
                ) : null}
              </button>
              {expanded ? (
                <div className="border-b border-border bg-surface/60 p-3">
                  <TraceDetail item={item} />
                </div>
              ) : null}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function TraceDetail({ item }: { item: TraceItem }) {
  const { t } = useI18n();
  return (
    <div className="motion-enter flex flex-col gap-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className={KIND_CLASS[item.kind]}>
          {t(`agent.trace.${item.kind}`)}
        </Badge>
        {item.model ? (
          <span className="font-mono text-muted">
            {item.model} · {t("agent.tokensShort", { count: item.tokens ?? 0 })}
          </span>
        ) : null}
        {item.toolName === undefined ? null : (
          <span className="font-mono text-[10px] text-foreground">{item.toolName}</span>
        )}
        {item.status === undefined ? null : (
          <span
            className={cn(
              "text-[11px]",
              item.status === "error"
                ? "text-down"
                : item.status === "done"
                  ? "text-up"
                  : "text-faint",
            )}
          >
            {item.status === "pending" ? t("agent.trace.pending") : t(`agent.tool.${item.status}`)}
          </span>
        )}
        {item.durationMs === undefined ? null : (
          <span className="num text-[11px] text-faint">
            {t("agent.trace.duration")} {item.durationMs}ms
          </span>
        )}
      </div>
      <ReportView details={item.details} />
      <CollaborationView details={item.details} />
      {(
        [
          ["agent.trace.args", item.args],
          ["agent.trace.content", item.text],
          ["agent.trace.result", item.content],
          ["agent.trace.details", item.details],
        ] as const
      ).map(([label, value]) => {
        if (value === undefined) return null;
        const raw =
          label === "agent.trace.details" ||
          (label === "agent.trace.result" && item.details !== undefined);
        const body = (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-surface/60 p-3 font-mono text-[11px] leading-relaxed text-foreground/90">
            {typeof value === "string" ? value : pretty(value)}
          </pre>
        );
        return raw ? (
          <details key={label}>
            <summary className="cursor-pointer py-1 text-muted">{t(label)}</summary>
            {body}
          </details>
        ) : (
          <section key={label}>
            <h3 className="mb-1 text-[11px] text-muted">{t(label)}</h3>
            {body}
          </section>
        );
      })}
    </div>
  );
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatClock(at: number, locale: string): string {
  return new Date(at).toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}
