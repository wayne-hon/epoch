"use client";

import type { AgentMessage, AssistantMessage } from "@epoch/agent";
import { Badge, cn } from "@epoch/ui";
import { useMemo, useState } from "react";
import type { LiveToolRun } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";
import { buildTrace, type TraceItem, type TraceKind, traceCounts } from "./trace-model";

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

/** 轨迹：左列事件时间线，右侧详情（参数 / 结果 / 耗时 / 错误）。 */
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
  const counts = traceCounts(items);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = items.find((item) => item.id === selectedId) ?? items.at(-1) ?? null;

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 w-[52%] min-w-[220px] flex-col border-r border-border/60">
        <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-2.5 py-1 text-[10px] text-faint">
          <span>{t("agent.trace.title")}</span>
          <span className="num">
            {counts.total} · {t("agent.trace.tools", { count: counts.toolCalls })}
            {counts.errors > 0 ? ` · ${t("agent.trace.errors", { count: counts.errors })}` : ""}
          </span>
        </div>
        <ol className="min-h-0 flex-1 overflow-y-auto">
          {items.length === 0 ? (
            <li className="px-3 py-6 text-center text-[10px] text-faint">
              {t("agent.trace.empty")}
            </li>
          ) : (
            items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  aria-pressed={selected?.id === item.id}
                  className={cn(
                    "flex w-full items-baseline gap-2 px-2.5 py-1 text-left text-[10px] transition-colors",
                    selected?.id === item.id ? "bg-panel/70" : "hover:bg-panel/40",
                  )}
                >
                  <span className="num shrink-0 text-[9px] text-faint">
                    {formatClock(item.at, locale)}
                  </span>
                  <Badge variant="outline" className={cn("shrink-0", KIND_CLASS[item.kind])}>
                    {item.kind}
                  </Badge>
                  <span className="min-w-0 flex-1 truncate text-foreground/90">
                    {item.title.length === 0 ? item.kind : item.title}
                  </span>
                  {item.durationMs === undefined ? null : (
                    <span className="num shrink-0 text-[9px] text-faint">{item.durationMs}ms</span>
                  )}
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      item.status === "error" && "bg-down",
                      item.status === "done" && "bg-up",
                      (item.status === "pending" || item.status === undefined) && "bg-faint",
                    )}
                  />
                </button>
              </li>
            ))
          )}
        </ol>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2">
        {selected === null ? (
          <p className="py-6 text-center text-[10px] text-faint">{t("agent.trace.empty")}</p>
        ) : (
          <TraceDetail item={selected} />
        )}
      </div>
    </div>
  );
}

function TraceDetail({ item }: { item: TraceItem }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-2 text-[10px]">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className={KIND_CLASS[item.kind]}>
          {item.kind}
        </Badge>
        {item.toolName === undefined ? null : (
          <span className="font-mono text-[10px] text-foreground">{item.toolName}</span>
        )}
        {item.status === undefined ? null : (
          <span
            className={cn(
              "text-[9px]",
              item.status === "error"
                ? "text-down"
                : item.status === "done"
                  ? "text-up"
                  : "text-faint",
            )}
          >
            {item.status}
          </span>
        )}
        {item.durationMs === undefined ? null : (
          <span className="num text-[9px] text-faint">
            {t("agent.trace.duration")} {item.durationMs}ms
          </span>
        )}
      </div>
      {item.args === undefined ? null : (
        <section>
          <h3 className="mb-0.5 text-[9px] text-faint">{t("agent.trace.args")}</h3>
          <pre className="max-h-64 overflow-auto rounded border border-border/60 bg-surface/60 p-1.5 font-mono text-[9px] leading-relaxed text-foreground/90">
            {pretty(item.args)}
          </pre>
        </section>
      )}
      {item.text === undefined ? null : (
        <section>
          <h3 className="mb-0.5 text-[9px] text-faint">{t("agent.trace.content")}</h3>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border/60 bg-surface/60 p-1.5 font-mono text-[9px] leading-relaxed text-foreground/90">
            {item.text}
          </pre>
        </section>
      )}
      {item.content === undefined ? null : (
        <section>
          <h3 className="mb-0.5 text-[9px] text-faint">{t("agent.trace.result")}</h3>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border/60 bg-surface/60 p-1.5 font-mono text-[9px] leading-relaxed text-foreground/90">
            {item.content}
          </pre>
        </section>
      )}
      {item.details === undefined ? null : (
        <section>
          <h3 className="mb-0.5 text-[9px] text-faint">{t("agent.trace.details")}</h3>
          <pre className="max-h-64 overflow-auto rounded border border-border/60 bg-surface/60 p-1.5 font-mono text-[9px] leading-relaxed text-foreground/90">
            {pretty(item.details)}
          </pre>
        </section>
      )}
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
  });
}
