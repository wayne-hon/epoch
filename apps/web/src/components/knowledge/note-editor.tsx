"use client";
import { type Claim, claimLimits, grounded } from "@epoch/agent/knowledge";
import { cn } from "@epoch/ui";
import { X } from "lucide-react";
import { useState } from "react";
import { ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { type Article, articleURL, browse, FindingMatch, write } from "@/lib/knowledge";
import { Markdown } from "../markdown";
export const control =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-muted transition-colors hover:border-border-strong hover:text-foreground disabled:opacity-50";
export const primary = cn(control, "border-accent/40 bg-accent/10 text-accent hover:bg-accent/20");

export function NoteEditor({
  note,
  seed,
  source,
  onClose,
  onSave,
}: {
  note: Article | null;
  seed?: Claim;
  source?: { name: string; content: string };
  onClose: () => void;
  onSave: (id: string) => void;
}) {
  const { t } = useI18n();
  const [target, setTarget] = useState(note);
  const [candidate, setCandidate] = useState<Claim | null>(null);
  const initial = note ?? seed;
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [scope, setScope] = useState(initial?.scope ?? "");
  const [evidence, setEvidence] = useState(initial?.evidence ?? "");
  const [match, setMatch] = useState<FindingMatch | null>(null);
  const [searchable, setSearchable] = useState(note?.searchable ?? false);
  const ready = grounded({ scope, evidence });
  const copied = !!source && source.content.trim() === body.trim();
  const invalid =
    copied ||
    !title.trim() ||
    !body.trim() ||
    body.length > claimLimits.body ||
    (searchable && !ready);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState(false);
  function close() {
    if (
      !pending &&
      ((title === (initial?.title ?? "") &&
        scope === (initial?.scope ?? "") &&
        evidence === (initial?.evidence ?? "") &&
        body === (initial?.body ?? "") &&
        searchable === (note?.searchable ?? false)) ||
        window.confirm(t("kb.discard")))
    )
      onClose();
  }
  async function revise() {
    if (!match || pending) return;
    setPending(true);
    try {
      const { article } = await browse("business", "", match.note.id);
      if (!article?.revision) throw new Error("Note unavailable");
      setCandidate({ title, body, evidence, scope });
      setTarget(article);
      setTitle(article.title);
      setBody(article.body);
      setEvidence(article.evidence);
      setScope(article.scope);
      setSearchable(article.searchable);
      setMatch(null);
      setPreview(false);
      setError("");
    } catch {
      setError(t("kb.conflict"));
    } finally {
      setPending(false);
    }
  }
  async function submit(acknowledge?: string) {
    if (pending || invalid || (match && !acknowledge)) return;
    setPending(true);
    setError("");
    const draft = { title, body, searchable, scope, evidence };
    try {
      onSave(
        await write(
          target?.revision
            ? { action: "edit", id: target.id, revision: target.revision, draft, acknowledge }
            : { action: "create", draft, acknowledge },
        ),
      );
    } catch (cause) {
      if (cause instanceof FindingMatch) {
        setMatch(cause);
        return;
      }
      setError(
        t(cause instanceof ApiClientError && cause.status === 409 ? "kb.conflict" : "kb.saveError"),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <dialog
      ref={(node) => {
        if (node && !node.open) node.showModal();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      className="motion-enter fixed inset-0 m-auto w-[min(94vw,44rem)] rounded-xl border border-border bg-surface p-5 text-foreground backdrop:bg-black/50"
    >
      <form
        className="flex max-h-[82dvh] flex-col gap-3 overflow-y-auto [&>*]:shrink-0"
        onChange={() => setMatch(null)}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">{t(target ? "kb.edit" : "kb.create")}</h2>
          <div className="flex items-center gap-2">
            <button type="button" className={control} onClick={() => setPreview(!preview)}>
              {t(preview ? "kb.edit" : "kb.preview")}
            </button>
            <button type="button" aria-label={t("kb.cancel")} onClick={close}>
              <X className="size-4" />
            </button>
          </div>
        </div>
        <input
          aria-label={t("kb.title")}
          placeholder={t("kb.title")}
          maxLength={claimLimits.title}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="rounded border border-border bg-background p-3 text-sm"
        />
        {candidate ? (
          <div className="space-y-1 rounded border border-accent/40 p-2 text-xs">
            <strong>{t("kb.revising")}</strong>
            <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words text-muted">
              {[candidate.body, candidate.evidence, candidate.scope].filter(Boolean).join("\n")}
            </p>
          </div>
        ) : null}
        {source ? (
          <details className="rounded border border-border p-2 text-xs text-muted">
            <summary className="cursor-pointer">
              {t("kb.sourceOnly")} · {source.name}
            </summary>
            <pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words">
              {source.content}
            </pre>
          </details>
        ) : null}
        <div className="flex justify-between text-xs text-muted">
          <span>{t("kb.finding")}</span>
          <span>
            {body.length}/{claimLimits.body}
          </span>
        </div>
        {preview ? (
          <div className="h-[20dvh] overflow-auto">
            <Markdown>{body}</Markdown>
          </div>
        ) : (
          <textarea
            aria-label={t("kb.body")}
            placeholder={t("kb.body")}
            maxLength={claimLimits.body}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="h-[20dvh] resize-none rounded border border-border bg-background p-3 text-sm leading-relaxed"
          />
        )}
        <input
          aria-label={t("kb.evidence")}
          placeholder={t("kb.evidence")}
          value={evidence}
          maxLength={claimLimits.evidence}
          onChange={(e) => setEvidence(e.target.value)}
          className="rounded border border-border bg-background p-2 text-sm"
        />
        <input
          aria-label={t("kb.scope")}
          placeholder={t("kb.scope")}
          value={scope}
          maxLength={claimLimits.scope}
          onChange={(e) => setScope(e.target.value)}
          className="rounded border border-border bg-background p-2 text-sm"
        />
        {!ready ? <p className="text-xs text-muted">{t("kb.draftHint")}</p> : null}
        <label className="flex items-center gap-2 text-xs text-muted">
          <input
            type="checkbox"
            disabled={!ready && !searchable}
            checked={searchable}
            onChange={(e) => setSearchable(e.target.checked)}
          />
          {t("kb.allow")}
        </label>
        {match ? (
          <div className="space-y-2 rounded border border-warning/40 p-3 text-xs" role="alert">
            <p>{t(match.exact ? "kb.duplicate" : "kb.similar")}</p>
            <a
              className="text-accent underline"
              href={articleURL("business", match.note.id)}
              target="_blank"
              rel="noreferrer"
            >
              {match.note.title} ↗
            </a>{" "}
            {!target ? (
              <button
                type="button"
                className={control}
                disabled={pending}
                onClick={() => void revise()}
              >
                {t("kb.revise")}
              </button>
            ) : null}{" "}
            {!match.exact ? (
              <button
                type="button"
                className={control}
                disabled={pending}
                onClick={() => void submit(match.note.id)}
              >
                {t("kb.distinct")}
              </button>
            ) : null}
          </div>
        ) : null}
        {copied ? (
          <p role="alert" className="text-xs text-warning">
            {t("kb.copiedReport")}
          </p>
        ) : null}
        {error ? (
          <p className="text-xs text-down" role="alert">
            {error}
          </p>
        ) : null}
        <button className={primary} disabled={pending || invalid || !!match} type="submit">
          {t(ready ? "kb.save" : "kb.saveDraft")}
        </button>
      </form>
    </dialog>
  );
}
