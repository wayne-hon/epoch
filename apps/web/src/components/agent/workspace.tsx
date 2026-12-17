"use client";
import type { WorkspaceCommand } from "@epoch/agent/workspace";
import { useQuery } from "@tanstack/react-query";
import { Archive, ArrowDownToLine, GitBranch, Trash2 } from "lucide-react";
import { useState } from "react";
import { type AgentSession, getFiles } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";
import { SaveNote } from "../knowledge/save-note";

export function SessionActions({
  folders,
  onClose,
  session,
  sessions,
  busy,
  onManage,
  onSelect,
}: {
  folders: { id: string; name: string }[];
  onClose: () => void;
  session: AgentSession;
  sessions: AgentSession[];
  busy: boolean;
  onManage: (command: WorkspaceCommand) => Promise<void>;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState(session.title);
  const [confirm, setConfirm] = useState(false);
  const files = useQuery({
    queryKey: ["agent-files", session.id, busy],
    queryFn: () => getFiles(session.id),
    gcTime: 0,
    retry: false,
    enabled: !busy,
  });
  const parent = sessions.find((item) => item.id === session.parentId);
  const button =
    "inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-2 hover:bg-panel disabled:opacity-50";
  return (
    <dialog
      aria-label={session.title}
      ref={(node) => {
        if (node && !node.open) node.showModal();
      }}
      onClose={onClose}
      className="motion-enter fixed inset-0 m-auto max-h-[85dvh] w-[min(92vw,30rem)] space-y-4 overflow-y-auto rounded-xl border border-border bg-surface p-4 text-xs text-foreground shadow-xl backdrop:bg-black/40"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="truncate text-sm font-semibold">{session.title}</h2>
        <button
          type="button"
          aria-label={t("agent.closePanel")}
          className="px-2 text-lg"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <label className="flex items-center gap-3">
        {t("agent.moveTo")}
        <select
          className="min-w-0 flex-1 rounded border border-border bg-background p-2"
          disabled={busy}
          value={session.workspaceId ?? ""}
          onChange={(e) => void onManage({ action: "move", workspaceId: e.target.value || null })}
        >
          <option value="">{t("agent.defaultFolder")}</option>
          {folders.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {parent ? (
        <button type="button" className="text-accent" onClick={() => onSelect(parent.id)}>
          {t("agent.parent")} · {parent.title}
        </button>
      ) : null}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && title.trim()) void onManage({ action: "rename", title: title.trim() });
        }}
      >
        <input
          className="min-w-0 flex-1 rounded border border-border bg-surface px-2"
          aria-label={t("agent.rename")}
          value={title}
          maxLength={80}
          onChange={(e) => setTitle(e.target.value)}
        />
        <button
          type="submit"
          disabled={busy || !title.trim() || title.trim() === session.title}
          className={button}
        >
          {t("agent.rename")}
        </button>
      </form>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={button}
          disabled={busy}
          onClick={() => void onManage({ action: "branch" })}
        >
          <GitBranch className="size-4" />
          {t("agent.branch")}
        </button>
        <button
          type="button"
          className={button}
          disabled={busy}
          onClick={() => void onManage({ action: "archive", archived: !session.archived })}
        >
          <Archive className="size-4" />
          {t(session.archived ? "agent.restore" : "agent.archive")}
        </button>
      </div>
      <div className="space-y-2 border-y border-border py-4">
        <h3>{t("agent.files")}</h3>
        <p className="text-muted">
          {files.isError
            ? t("agent.fileError")
            : files.isPending
              ? t("agent.loadingFiles")
              : files.data.length === 0
                ? t("agent.noFiles")
                : null}
        </p>
        {files.data?.map((file) => (
          <details key={file.name} className="rounded border border-border p-2">
            <summary className="cursor-pointer break-all">{file.name}</summary>
            <pre className="my-2 max-h-56 overflow-auto whitespace-pre-wrap break-words text-muted">
              {file.content}
            </pre>
            <a
              download={file.name}
              href={`data:text/markdown;charset=utf-8,${encodeURIComponent(file.content)}`}
              className={button}
            >
              <ArrowDownToLine className="size-3" />
              {file.name}
            </a>
            <SaveNote name={file.name} content={file.content} />
          </details>
        ))}
      </div>
      {confirm ? (
        <div role="alert" className="space-y-2 rounded border border-down/40 p-3">
          <p>
            {session.title} · {t("agent.confirmDelete")}
          </p>
          <button type="button" className={button} onClick={() => setConfirm(false)}>
            {t("agent.cancel")}
          </button>{" "}
          <button
            type="button"
            disabled={busy}
            className={`${button} text-down`}
            onClick={() => void onManage({ action: "delete", confirm: session.id })}
          >
            {t("agent.delete")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy}
          className={`${button} text-down`}
          onClick={() => setConfirm(true)}
        >
          <Trash2 className="size-4" />
          {t("agent.delete")}
        </button>
      )}
    </dialog>
  );
}
