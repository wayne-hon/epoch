"use client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Brain, Pencil, Plus, RefreshCw, Save, Settings2, Trash2, X } from "lucide-react";
import { useState } from "react";
import { API_URL, ApiClientError, fetchJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type Note = { id: string; note: string; createdAt: number };
export function MemoryView({ sessionId, settings }: { sessionId: string; settings: () => void }) {
  const url = `${API_URL}/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/memories`;
  const { locale, t } = useI18n();

  const [filter, search] = useState("");
  const [draft, set] = useState<{ id?: string; note: string } | null>(null);
  const q = useQuery({
    queryKey: ["agent-memories", sessionId],
    gcTime: 0,
    retry: false,
    refetchInterval: 15000,
    queryFn: () =>
      fetchJson<{ items: Note[]; recallLimit: number }>(url, {
        credentials: "include",
        cache: "no-store",
      }),
  });
  const mutation = useMutation({
    mutationFn: (data: object) =>
      fetchJson(url, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    onSuccess: async () => {
      set(null);
      search("");
      await q.refetch();
    },
  });
  const busy = mutation.isPending;
  const items = q.data?.items ?? [];
  const limit = q.data?.recallLimit ?? 0;
  const rows = items.filter((n) => n.note.toLowerCase().includes(filter.trim().toLowerCase()));
  const button =
    "inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-panel disabled:opacity-50";
  return (
    <section className="mx-auto w-full max-w-4xl space-y-4 p-4 text-xs">
      <header className="flex flex-wrap items-center gap-2">
        <Brain className="size-5 text-accent" />
        <h1 className="mr-auto text-base font-semibold">{t("agent.memory")}</h1>
        <button type="button" title={t("agent.settings")} onClick={settings} className={button}>
          <Settings2 className="size-4" />
          {t("agent.settings")}
        </button>
        <button
          type="button"
          className="flex items-center gap-1 rounded bg-foreground px-3 py-2 text-background"
          disabled={!!draft || busy || !q.data || q.isError}
          onClick={() => {
            mutation.reset();
            set({ note: "" });
          }}
        >
          <Plus className="size-4" />
          {t("agent.sessionMemory.newMemory")}
        </button>
      </header>
      {q.isError ? (
        <p role="alert">
          {q.error instanceof ApiClientError && q.error.status === 401
            ? t("agent.sessionMemory.signInToViewMemories")
            : t("agent.sessionMemory.memoryUnavailable")}
          <button type="button" className={button} onClick={() => void q.refetch()}>
            {t("agent.sessionMemory.retry")}
          </button>
        </p>
      ) : q.isPending ? (
        "…"
      ) : (
        <>
          <p className="text-muted">
            {t("agent.sessionMemory.scope", { count: items.length, limit })}
          </p>
          {draft && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                mutation.mutate({
                  action: draft.id ? "edit" : "add",
                  id: draft.id,
                  note: draft.note.trim(),
                });
              }}
            >
              <textarea
                className="w-full rounded-md border border-border bg-surface p-3 text-sm"
                rows={4}
                aria-label={t("agent.memory")}
                value={draft.note}
                maxLength={300}
                disabled={busy}
                onChange={(e) => set({ ...draft, note: e.target.value })}
              />
              <div className="flex items-center justify-end gap-2">
                <span className="mr-auto text-muted">{draft.note.length}/300</span>
                <button
                  type="button"
                  disabled={busy}
                  className={button}
                  onClick={() => {
                    mutation.reset();
                    set(null);
                  }}
                >
                  <X className="size-4" />
                  {t("agent.sessionMemory.cancel")}
                </button>
                <button type="submit" className={button} disabled={busy || !draft.note.trim()}>
                  <Save className="size-4" />
                  {t("agent.sessionMemory.save")}
                </button>
              </div>
            </form>
          )}
          {mutation.isError && (
            <p role="alert" className="text-warning">
              {mutation.error instanceof ApiClientError && mutation.error.status === 409
                ? t("agent.sessionMemory.duplicateOrRemovedMemory")
                : t("agent.sessionMemory.updateFailed")}
            </p>
          )}
          <div className="flex gap-2">
            <input
              type="search"
              aria-label={t("agent.sessionMemory.searchMemories")}
              placeholder={t("agent.sessionMemory.searchMemories")}
              value={filter}
              onChange={(e) => search(e.target.value)}
              className="min-w-0 flex-1 rounded border border-border bg-background px-3 py-2"
            />
            <button
              type="button"
              title={t("agent.sessionMemory.refresh")}
              className={button}
              onClick={() => void q.refetch()}
            >
              <RefreshCw className="size-4" />
            </button>
          </div>
          {!rows.length && (
            <p className="py-10 text-center text-muted">
              {items.length
                ? t("agent.sessionMemory.noMatches")
                : t("agent.sessionMemory.noMemoriesYet")}
            </p>
          )}
          {rows.map((row) => (
            <div key={row.id} className="flex items-start gap-1 border-b border-border pb-3">
              <div className="min-w-0 flex-1">
                <p className="whitespace-pre-wrap break-words text-sm">{row.note}</p>
                <p className="mt-1 text-muted">
                  {new Date(row.createdAt).toLocaleString(locale)} ·{" "}
                  {items.indexOf(row) < limit
                    ? t("agent.sessionMemory.available")
                    : t("agent.sessionMemory.outsideRecallWindow")}
                </p>
              </div>
              <button
                className={button}
                disabled={busy || !!draft}
                title={t("agent.sessionMemory.edit")}
                type="button"
                onClick={() => {
                  mutation.reset();
                  set(row);
                }}
              >
                <Pencil className="size-4" />
              </button>
              <button
                className={button}
                disabled={busy || !!draft}
                title={t("agent.sessionMemory.delete")}
                type="button"
                onClick={() => {
                  if (window.confirm(t("agent.sessionMemory.deleteThisMemoryExistingChats")))
                    mutation.mutate({ action: "delete", id: row.id });
                }}
              >
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}{" "}
        </>
      )}
    </section>
  );
}
