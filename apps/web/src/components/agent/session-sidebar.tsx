"use client";

import { cn, Skeleton } from "@epoch/ui";
import { CalendarClock, MessageSquarePlus, Settings2 } from "lucide-react";
import type { AgentSession } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";

/** 会话列表：只保留「新建 + 列表 + 时间」，没有说明性文案，列表自身滚动。 */
export function SessionSidebar({
  sessions,
  current,
  loading,
  onNew,
  onSelect,
  activePanel,
  onOpenAutomations,
  onOpenSettings,
  className,
}: {
  sessions: AgentSession[];
  current: AgentSession | null;
  loading?: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
  activePanel: "chat" | "automations" | "settings";
  onOpenAutomations: () => void;
  onOpenSettings: () => void;
  className?: string;
}) {
  const { t, formatDate } = useI18n();
  const items = current
    ? [current, ...sessions.filter((session) => session.id !== current.id)]
    : sessions;

  return (
    <aside className={cn("flex min-h-0 flex-col gap-1.5", className)}>
      <button
        type="button"
        onClick={onOpenAutomations}
        aria-pressed={activePanel === "automations"}
        className={cn(
          "flex h-7 shrink-0 items-center gap-1.5 rounded border px-2 text-left text-[10px] transition-colors",
          activePanel === "automations"
            ? "border-border-strong bg-panel/80 text-foreground"
            : "border-border/70 text-muted hover:border-border-strong hover:text-foreground",
        )}
      >
        <CalendarClock className="size-3" />
        {t("agent.automations.title")}
      </button>
      <button
        type="button"
        onClick={onOpenSettings}
        aria-pressed={activePanel === "settings"}
        className={cn(
          "flex h-7 shrink-0 items-center gap-1.5 rounded border px-2 text-left text-[10px] transition-colors",
          activePanel === "settings"
            ? "border-border-strong bg-panel/80 text-foreground"
            : "border-border/70 text-muted hover:border-border-strong hover:text-foreground",
        )}
      >
        <Settings2 className="size-3" />
        {t("agent.settings")}
      </button>
      <button
        type="button"
        onClick={onNew}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded border border-border/70 px-2 text-[10px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
      >
        <MessageSquarePlus className="size-3" />
        {t("agent.newAnalysis")}
      </button>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border/80 bg-surface/40">
        <div className="flex shrink-0 items-center justify-between px-2 py-1 text-[9px] uppercase tracking-[0.14em] text-faint">
          <span>{t("agent.sessions")}</span>
          <span className="num">{items.length}</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          {loading ? (
            <div className="space-y-1">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : items.length === 0 ? (
            <p className="px-1.5 py-2 text-[10px] text-faint">{t("agent.sidebarEmpty")}</p>
          ) : (
            items.map((session) => {
              const active = session.id === current?.id;
              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => onSelect(session.id)}
                  className={cn(
                    "mb-0.5 w-full rounded px-1.5 py-1.5 text-left transition-colors",
                    active ? "bg-panel/80" : "hover:bg-panel/40",
                  )}
                >
                  <span
                    className={cn(
                      "block truncate text-[10px]",
                      active ? "text-foreground" : "text-muted",
                    )}
                  >
                    {session.title}
                  </span>
                  <span className="mt-0.5 block font-mono text-[8px] text-faint">
                    {formatWhen(session.updatedAt, formatDate)}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}

function formatWhen(
  iso: string,
  formatDate: (value: string, options?: Intl.DateTimeFormatOptions) => string,
): string {
  const date = new Date(iso);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? formatDate(iso, { dateStyle: undefined, timeStyle: "short" })
    : formatDate(iso, { dateStyle: "medium", timeStyle: undefined });
}
