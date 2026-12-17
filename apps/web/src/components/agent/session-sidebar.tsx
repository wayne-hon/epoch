"use client";
import type { FolderCommand, WorkspaceCommand } from "@epoch/agent/workspace";
import { cn } from "@epoch/ui";
import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  CalendarClock,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  FolderPlus,
  GitBranch,
  MessageSquare,
  Plus,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { type AgentSession, updateFolder } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";
import { SessionActions } from "./workspace";

type Folder = { id: string; name: string };

export type Panel = "chat" | "automations" | "settings";
interface Props {
  folders: Folder[];
  sessions: AgentSession[];
  current: AgentSession | null;
  dock: boolean;
  drawer: boolean;
  onClose: () => void;
  loading: boolean;
  busy: boolean;
  activeBusy: boolean;
  onNew: (id: string | null) => Promise<void>;
  onSelect: (id: string) => void;
  onManage: (cmd: WorkspaceCommand, id: string) => Promise<void>;
  presets: Folder[];
  presetId: string;
  onPreset: (id: string) => void;
  activePanel: Panel;
  onPanel: (value: Panel) => void;
}
const icon =
  "grid size-7 shrink-0 place-items-center rounded text-muted hover:bg-panel hover:text-foreground disabled:opacity-40";
export function SessionSidebar({
  folders,
  sessions,
  current,
  dock,
  drawer,
  onClose,
  loading,
  busy,
  activeBusy,
  onNew,
  onSelect,
  onManage,
  presets,
  presetId,
  onPreset,
  activePanel,
  onPanel,
}: Props) {
  const { t, formatDate } = useI18n();
  const query = useQueryClient();
  const [editing, setEditing] = useState<Folder | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const all = current ? [current, ...sessions.filter((s) => s.id !== current.id)] : sessions;
  const item = all.find((s) => s.id === selected);
  const tree = [{ id: "", name: t("agent.defaultFolder") }, ...folders];
  const [folded, setFolded] = useState<Set<string>>(new Set());
  async function folder(command: FolderCommand) {
    setPending(true);
    setError(false);
    try {
      await updateFolder(command);
      setEditing(null);
      await query.invalidateQueries({ queryKey: ["agent-sessions"] });
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }
  async function create(id: string) {
    if (pending || busy) return;
    setPending(true);
    setFolded((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    try {
      await onNew(id || null);
    } finally {
      setPending(false);
    }
  }
  function row(s: AgentSession) {
    const active = s.id === current?.id;
    const title = s.title === "New analysis" ? t("agent.newAnalysis") : s.title;
    const Icon = s.parentId ? GitBranch : MessageSquare;
    return (
      <div
        key={s.id}
        className={cn(
          "group ml-3 flex items-center rounded-md pl-2",
          active && activePanel === "chat"
            ? "bg-accent/10 text-accent"
            : "text-muted hover:bg-panel/60",
        )}
      >
        <button
          type="button"
          aria-current={active ? "page" : undefined}
          onClick={() => onSelect(s.id)}
          className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left text-xs"
        >
          <Icon className="size-3 shrink-0" />
          <span
            className="truncate"
            title={`${title} · ${formatDate(s.updatedAt, { dateStyle: "short", timeStyle: "short" })}`}
          >
            {title}
          </span>
          {s.title === "New analysis" ? (
            <span className="ml-auto shrink-0 text-[10px] tabular-nums text-faint">
              {formatDate(s.updatedAt, { dateStyle: undefined, timeStyle: "short" })}
            </span>
          ) : null}
          {s.archived ? <Archive className="size-3 shrink-0" /> : null}
        </button>
        <button
          type="button"
          className={icon}
          aria-label={t("agent.actions", { name: title })}
          title={t("agent.actions", { name: title })}
          onClick={() => setSelected(s.id)}
        >
          <Ellipsis className="size-4" />
        </button>
      </div>
    );
  }
  const content = (
    <>
      <div className="flex items-center gap-1">
        <strong className="mr-auto text-xs">{t("agent.workspace")}</strong>
        <button
          type="button"
          aria-label={t("agent.newFolder")}
          title={t("agent.newFolder")}
          className={icon}
          onClick={() => setEditing({ id: "", name: "" })}
        >
          <FolderPlus className="size-4" />
        </button>
        {drawer ? (
          <button
            className={icon}
            type="button"
            onClick={onClose}
            aria-label={t("agent.closePanel")}
          >
            <X className="size-4" />
          </button>
        ) : null}
      </div>
      <label className="flex items-center justify-between gap-1 text-[11px] text-muted">
        {t("agent.preset.mode")}
        <select
          value={presetId}
          aria-label={t("agent.preset.mode")}
          onChange={(e) => onPreset(e.target.value)}
          className="h-7 min-w-0 max-w-[58%] rounded border border-border bg-surface px-1 text-foreground"
        >
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {editing ? (
        <form
          className="space-y-2 rounded-md border border-border bg-surface p-2"
          onSubmit={(e) => {
            e.preventDefault();
            const name = editing.name.trim();
            if (!name || pending) return;
            void folder(
              editing.id ? { action: "rename", id: editing.id, name } : { action: "create", name },
            );
          }}
        >
          <input
            className="w-full rounded border border-border bg-background p-1.5 text-xs"
            aria-label={t("agent.folderName")}
            placeholder={t("agent.folderName")}
            maxLength={60}
            value={editing.name}
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
          />
          <div className="flex items-center gap-2 text-xs">
            <button
              type="submit"
              disabled={pending || !editing.name.trim()}
              className="text-accent"
            >
              {t(editing.id ? "agent.rename" : "agent.create")}
            </button>
            <button type="button" onClick={() => setEditing(null)}>
              {t("agent.cancel")}
            </button>
            {editing.id ? (
              <button
                type="button"
                disabled={pending || all.some((s) => s.workspaceId === editing.id)}
                title={
                  all.some((s) => s.workspaceId === editing.id)
                    ? t("agent.emptyOnly")
                    : t("agent.deleteFolder")
                }
                aria-label={t("agent.deleteFolder")}
                className={cn(icon, "ml-auto text-down")}
                onClick={() => {
                  if (window.confirm(`${editing.name} · ${t("agent.deleteFolder")}?`))
                    void folder({ action: "delete", id: editing.id });
                }}
              >
                <Trash2 className="size-3.5" />
              </button>
            ) : null}
          </div>
        </form>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-down">
          {t("agent.folderError")}
        </p>
      ) : null}
      <div
        aria-busy={loading}
        className="min-h-0 flex-1 space-y-1 overflow-y-auto border-y border-border/70 py-2"
      >
        {tree.map((f) => {
          const children = all.filter((s) => (s.workspaceId ?? "") === f.id);
          const visible = children.filter((s) => !s.archived);
          const archived = children.filter((s) => s.archived);
          const open = !folded.has(f.id);
          return (
            <section key={f.id}>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-expanded={open}
                  className="flex min-w-0 flex-1 items-center gap-1 py-2 text-xs font-medium"
                  onClick={() =>
                    setFolded((prev) => {
                      const next = new Set(prev);
                      if (open) next.add(f.id);
                      else next.delete(f.id);
                      return next;
                    })
                  }
                >
                  <ChevronRight
                    className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
                  />
                  <FolderOpen className="size-3.5 shrink-0 text-muted" />
                  <span className="truncate">{f.name}</span>
                  <span className="ml-1 text-[10px] text-faint">{visible.length}</span>
                </button>
                {f.id ? (
                  <button
                    className={icon}
                    type="button"
                    aria-label={`${t("agent.renameFolder")} · ${f.name}`}
                    onClick={() => setEditing(f)}
                  >
                    <Ellipsis className="size-3.5" />
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy || pending}
                  title={t("agent.newAnalysis")}
                  aria-label={`${t("agent.newAnalysis")} · ${f.name}`}
                  className={icon}
                  onClick={() => void create(f.id)}
                >
                  <Plus className="size-4" />
                </button>
              </div>
              {open ? (
                <div className="ml-1.5 border-l border-border/70">
                  {visible.map(row)}
                  {!children.length && !loading ? (
                    <button
                      className="px-4 py-2 text-[11px] text-faint hover:text-accent"
                      type="button"
                      onClick={() => void create(f.id)}
                    >
                      {t("agent.newAnalysis")}
                    </button>
                  ) : null}
                  {archived.length ? (
                    <details className="text-muted">
                      <summary className="ml-4 cursor-pointer py-1 text-[11px]">
                        {t("agent.archived")} · {archived.length}
                      </summary>
                      {archived.map(row)}
                    </details>
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
      {(
        [
          ["automations", CalendarClock, "agent.automations.title"],
          ["settings", Settings2, "agent.settings"],
        ] as const
      ).map(([key, Icon, label]) => (
        <button
          type="button"
          key={key}
          aria-pressed={activePanel === key}
          className="flex items-center gap-2 rounded-md px-2 py-2 text-xs text-muted hover:bg-panel aria-pressed:text-accent"
          onClick={() => onPanel(key)}
        >
          <Icon className="size-4" />
          {t(label)}
        </button>
      ))}
      {item ? (
        <SessionActions
          key={item.id}
          session={item}
          folders={folders}
          sessions={all}
          busy={busy || (activeBusy && item.id === current?.id)}
          onClose={() => setSelected(null)}
          onSelect={(id) => {
            setSelected(null);
            onSelect(id);
          }}
          onManage={async (cmd) => {
            await onManage(cmd, item.id);
            if (cmd.action === "branch" || cmd.action === "delete") setSelected(null);
          }}
        />
      ) : null}
    </>
  );
  const layout = "flex min-h-0 flex-col gap-2 bg-background p-2";
  if (drawer)
    return (
      <dialog
        aria-label={t("agent.workspace")}
        ref={(el) => {
          if (el && !el.open) el.showModal();
        }}
        onCancel={(e) => {
          e.preventDefault();
          onClose();
        }}
        className={cn(
          layout,
          "fixed inset-y-0 left-0 m-0 h-dvh max-h-dvh w-72 max-w-[90vw] border-r border-border text-foreground backdrop:bg-black/40",
        )}
      >
        {content}
      </dialog>
    );
  return dock ? null : <aside className={cn(layout, "hidden lg:flex")}>{content}</aside>;
}
