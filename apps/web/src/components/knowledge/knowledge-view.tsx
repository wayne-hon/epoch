"use client";
import { cn } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookMarked,
  BookOpen,
  Code2,
  Copy,
  FileText,
  FolderGit2,
  LockKeyhole,
  Plus,
  RefreshCw,
  Search,
  SquarePen,
  Trash2,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ApiClientError } from "@/lib/api";
import { authClient } from "@/lib/auth";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import {
  type Article,
  articleURL,
  browse,
  type Library,
  resolveArticleLink,
  write,
} from "@/lib/knowledge";
import { usePageHeight } from "../layout/use-page-height";
import { Markdown } from "../markdown";
import { control, NoteEditor, primary } from "./note-editor";

const labels: Record<string, TranslationKey> = {
  personal: "kb.personal",
  business: "kb.methods",
  design: "kb.design",
  operations: "kb.operations",
  subsystems: "kb.subsystems",
  root: "kb.root",
};
export function KnowledgeView() {
  const params = useSearchParams();
  const { data: auth } = authClient.useSession();
  const library: Library = params.get("library") === "engineering" ? "engineering" : "business";
  return (
    <LibraryDesk
      key={`${library}:${auth?.user.id ?? "guest"}`}
      library={library}
      id={params.get("id") || undefined}
      account={auth?.user.id}
    />
  );
}
function LibraryDesk({
  library,
  id,
  account,
}: {
  library: Library;
  id?: string;
  account?: string;
}) {
  const { t, formatDate } = useI18n();
  const height = usePageHeight(1024);
  const cache = useQueryClient();
  const [filter, setFilter] = useState("");
  const [q, setQ] = useState("");
  const [group, setGroup] = useState("");
  const [editor, setEditor] = useState<Article | null | undefined>();
  const [feedback, setFeedback] = useState("");
  const [showList, setShowList] = useState(!id);
  useEffect(() => setShowList(!id), [id]);
  const result = useQuery({
    queryKey: ["knowledge", account, library, q, id],
    queryFn: () => browse(library, q, id),
    gcTime: 0,
    retry: false,
    staleTime: 15000,
  });
  const data = result.data;
  const article = data?.article;
  const list = data?.items ?? [];
  const items = list.filter((row) => !group || row.group === group);
  function navigate(next: Library, key?: string, replace = false) {
    window.history[replace ? "replaceState" : "pushState"](null, "", articleURL(next, key));
    setShowList(!key);
    setFeedback("");
  }
  function search(value: string) {
    if (id) window.history.replaceState(null, "", articleURL(library));
    setFilter(value);
    setGroup("");
    setShowList(true);
  }
  useEffect(() => {
    const timer = setTimeout(() => setQ(filter.trim()), 200);
    return () => clearTimeout(timer);
  }, [filter]);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(t("kb.copied"));
    } catch {
      setFeedback(t("kb.copyError"));
    }
  }
  function saved(key?: string) {
    setEditor(undefined);
    setFilter("");
    setQ("");
    setGroup("");
    navigate("business", key, true);
    void cache.invalidateQueries({ queryKey: ["knowledge"] });
  }
  async function remove() {
    if (!article?.revision || !window.confirm(t("kb.confirm"))) return;
    try {
      await write({ action: "delete", id: article.id, revision: article.revision });
      saved();
      setShowList(true);
    } catch {
      setFeedback(t("kb.conflict"));
    }
  }
  const business = library === "business";
  return (
    <div
      data-knowledge-desk=""
      style={height === null ? undefined : { height }}
      className="mx-auto flex min-h-0 max-w-[100rem] flex-col px-3 py-3 sm:px-5"
    >
      <header className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="flex items-center gap-2 text-base font-semibold">
          <BookOpen className="size-5 text-accent" />
          {t("nav.knowledge")}
        </h1>
        <fieldset
          aria-label={t("kb.mode")}
          className="flex rounded-lg border border-border bg-surface p-1"
        >
          {(["business", "engineering"] as const).map((key) => {
            const locked = key === "engineering" && data?.canReadEngineering === false;
            const Icon = locked ? LockKeyhole : key === "business" ? BookMarked : Code2;
            return (
              <button
                key={key}
                type="button"
                disabled={locked}
                aria-pressed={library === key}
                title={locked ? t("kb.locked") : t(`kb.${key}`)}
                onClick={() => navigate(key)}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs text-muted aria-pressed:bg-panel aria-pressed:text-accent disabled:opacity-60"
              >
                <Icon className="size-3.5" />
                {t(`kb.${key}`)}
              </button>
            );
          })}
        </fieldset>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            className={control}
            title={t("kb.reload")}
            aria-label={t("kb.reload")}
            onClick={() => void result.refetch()}
          >
            <RefreshCw className={cn("size-3.5", result.isFetching && "animate-spin")} />
          </button>
          {business && data?.canWrite ? (
            <button type="button" onClick={() => setEditor(null)} className={primary}>
              <Plus className="size-3.5" />
              {t("kb.create")}
            </button>
          ) : business && data ? (
            <a href="/login" className="text-xs text-accent">
              {t("kb.login")}
            </a>
          ) : null}
        </div>
      </header>
      {feedback ? (
        <div role="status" className="mb-2 text-xs text-accent">
          {feedback}
        </div>
      ) : null}
      <div className="grid min-h-0 flex-1 overflow-hidden rounded-xl border border-border bg-surface/40 lg:grid-cols-[19rem_minmax(0,1fr)]">
        <aside
          className={cn(
            "min-h-0 flex-col border-border bg-surface/60 lg:flex lg:border-r",
            showList ? "flex" : "hidden",
          )}
        >
          <div className="space-y-3 border-b border-border p-3">
            <label className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 focus-within:border-accent/60">
              <Search className="size-4 text-muted" />
              <input
                type="search"
                value={filter}
                maxLength={120}
                onChange={(e) => search(e.target.value)}
                placeholder={t("kb.search")}
                aria-label={t("kb.search")}
                className="h-9 min-w-0 flex-1 bg-transparent text-xs outline-none"
              />
            </label>
            <div className="flex flex-wrap gap-1">
              {["", ...new Set(list.map((item) => item.group))].map((key) => (
                <button
                  key={key}
                  type="button"
                  className="rounded-md px-2 py-1 text-[11px] text-muted hover:bg-panel aria-pressed:bg-accent/10 aria-pressed:text-accent"
                  aria-pressed={group === key}
                  onClick={() => {
                    setGroup(key);
                    const first = list.find((item) => !key || item.group === key);
                    if (first && height !== null) navigate(library, first.id, true);
                  }}
                >
                  {t(labels[key] ?? "kb.all")} ·{" "}
                  {key ? list.filter((item) => item.group === key).length : list.length}
                </button>
              ))}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {result.isPending ? (
              <p className="p-4 text-xs text-muted">{t("kb.load")}</p>
            ) : !items.length && !result.isError ? (
              <p className="p-4 text-xs text-muted">{t("kb.empty")}</p>
            ) : null}
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-current={article?.id === item.id ? "page" : undefined}
                onClick={() => navigate(library, item.id)}
                className="mb-1 block w-full rounded-lg border border-transparent px-3 py-3 text-left transition-colors hover:bg-panel/60 aria-[current=page]:border-accent/25 aria-[current=page]:bg-accent/[0.06]"
              >
                <span className="flex items-center gap-1.5 text-[10px] text-faint">
                  <FileText className="size-3" />
                  {t(labels[item.group] ?? "kb.reference")}
                  {item.updatedAt ? (
                    <span className="ml-auto">
                      {formatDate(item.updatedAt, { dateStyle: "short" })}
                    </span>
                  ) : null}
                </span>
                <span className="my-1 block break-words text-[13px] font-medium">{item.title}</span>
                <span className="line-clamp-2 break-all text-[11px] leading-5 text-muted">
                  {item.excerpt}
                </span>
              </button>
            ))}
          </div>
        </aside>
        <div
          key={article?.id}
          className={cn(
            "min-w-0 overflow-y-auto lg:block",
            showList && !result.isError ? "hidden" : "block",
          )}
        >
          <button
            className="m-3 text-xs text-accent lg:hidden"
            type="button"
            onClick={() => setShowList(true)}
          >
            ← {t("kb.index")}
          </button>
          {result.isError ? (
            <div className="space-y-3 p-8 text-sm" role="alert">
              <p>
                {t(
                  result.error instanceof ApiClientError &&
                    [401, 403, 404].includes(result.error.status)
                    ? "kb.blocked"
                    : "kb.failed",
                )}
              </p>
              <button
                type="button"
                className={control}
                onClick={() => navigate("business", undefined, true)}
              >
                {t("kb.back")}
              </button>{" "}
              <button type="button" className={control} onClick={() => void result.refetch()}>
                {t("kb.retry")}
              </button>
            </div>
          ) : result.isPending ? (
            <p className="p-8 text-muted">{t("kb.load")}</p>
          ) : article ? (
            <article className="motion-enter mx-auto max-w-[56rem] px-5 py-6 sm:px-10 sm:py-9">
              <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted">
                <span className="rounded border border-accent/25 bg-accent/5 px-2 py-1 text-accent">
                  {t(labels[article.group] ?? "kb.reference")}
                </span>
                <code className="text-[11px]">{article.version}</code>
                {article.revision ? (
                  <span>
                    {t(
                      article.searchable
                        ? "kb.enabled"
                        : article.evidence && article.scope
                          ? "kb.private"
                          : "kb.draft",
                    )}
                  </span>
                ) : !business ? (
                  <span>{t("kb.git")}</span>
                ) : null}
                <div className="ml-auto flex gap-1">
                  <button
                    type="button"
                    className={control}
                    onClick={() =>
                      void copy(new URL(articleURL(library, article.id), location.origin).href)
                    }
                  >
                    <Copy className="size-3" />
                    {t("kb.copy")}
                  </button>
                  {article.revision ? (
                    <>
                      <button type="button" onClick={() => setEditor(article)} className={control}>
                        <SquarePen className="size-3" />
                        {t("kb.edit")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void remove()}
                        aria-label={t("kb.remove")}
                        className={control}
                      >
                        <Trash2 className="size-3.5 text-down" />
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
              <h2 className="mb-5 break-words text-2xl font-semibold tracking-tight">
                {article.title}
              </h2>
              {article.revision ? (
                <dl className="mb-4 space-y-2 rounded-md border border-border px-3 py-2 text-xs text-muted">
                  {(["evidence", "scope"] as const).map((field) => (
                    <div key={field}>
                      <dt className="font-medium text-foreground">{t(`kb.${field}`)}</dt>
                      <dd className="break-words">{article[field] || t("kb.missing")}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {article.sources.length ? (
                <div className="mb-6 rounded-lg border border-border bg-background/50 p-3">
                  <h3 className="mb-2 flex items-center gap-2 text-xs text-muted">
                    <FolderGit2 className="size-4" />
                    {t("kb.sources")}
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {[`docs/${article.id}`, ...article.sources].map((path) => (
                      <button
                        key={path}
                        type="button"
                        title={t("kb.ref")}
                        className="break-all rounded border border-border px-1.5 py-1 text-left font-mono text-[10px] text-muted hover:text-accent"
                        onClick={() => void copy(path)}
                      >
                        {path}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="[&_h2]:!mt-7 [&_h2]:!text-base [&_p]:!leading-7">
                <Markdown resolveLink={(href) => resolveArticleLink(library, article, href)}>
                  {article.body}
                </Markdown>
              </div>
              {article.related.length ? (
                <footer className="mt-7 space-y-2 border-t border-border pt-5">
                  <h3 className="text-xs text-muted">{t("kb.related")}</h3>
                  {article.related.map((key) => (
                    <button
                      type="button"
                      key={key}
                      className="mr-2 rounded border border-border px-2 py-1.5 text-xs text-accent"
                      onClick={() => {
                        search("");
                        navigate(library, key);
                      }}
                    >
                      {list.find((item) => item.id === key)?.title ?? key} ↗
                    </button>
                  ))}
                </footer>
              ) : null}
            </article>
          ) : null}
        </div>
      </div>
      {editor !== undefined ? (
        <NoteEditor note={editor} onClose={() => setEditor(undefined)} onSave={saved} />
      ) : null}
    </div>
  );
}
