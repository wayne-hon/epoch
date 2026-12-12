"use client";

import type { TeamRunResult } from "@epoch/core";
import { Button, buttonVariants, Card, CardContent, CardHeader, CardTitle, cn } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, RefreshCw, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { ApiClientError } from "@/lib/api";
import { localizeApiError } from "@/lib/api-error";
import { authClient } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { LaunchForm } from "./launch-form";
import { teamRunQuery, teamRunsQuery } from "./queries";
import { RunDetailPanel } from "./run-detail";
import { RunList, RunListSkeleton } from "./run-list";

/**
 * Team approval desk.
 *
 * Master-detail: the newest page of runs on the left, one audited run on the
 * right, a launch form above and the human-gate form at the bottom of the
 * detail. All endpoints are authenticated, so a 401 on the list replaces the
 * desk with an explicit sign-in card instead of an empty list.
 */
export function TeamView() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data: session, isPending: sessionPending } = authClient.useSession();
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const runsQuery = useQuery({ ...teamRunsQuery(), enabled: Boolean(session) });
  // The session is resolved first so a signed-out visitor gets one explicit
  // card instead of a 401-fetching skeleton; an expired session still maps to
  // the same card through the list error.
  const signedOut = !sessionPending && !session;
  const expired = runsQuery.error instanceof ApiClientError && runsQuery.error.status === 401;
  const unauthorized = signedOut || expired;
  // The first run is selected until the user picks another one; this keeps the
  // detail populated on load without a state-syncing effect.
  const activeRunId = selectedRunId ?? runsQuery.data?.[0]?.runId ?? null;
  const detailQuery = useQuery(teamRunQuery(activeRunId));

  const runs = runsQuery.data ?? [];

  function handleLaunched(run: TeamRunResult) {
    setSelectedRunId(run.runId);
    setNotice(run.status === "halted" ? t("team.launch.halted") : t("team.launch.success"));
  }

  function handleChanged(runId: string) {
    void queryClient.invalidateQueries({ queryKey: ["team-runs"] });
    void queryClient.invalidateQueries({ queryKey: ["team-run", runId] });
  }

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="eyebrow">{t("team.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("team.title")}
          </h1>
          <p className="mt-2 max-w-2xl text-xs leading-relaxed text-muted sm:text-sm">
            {t("team.subtitle")}
          </p>
        </div>
        <p className="max-w-full text-[10px] leading-relaxed text-faint sm:max-w-xs">
          {t("team.disclaimer")}
        </p>
      </header>

      {unauthorized ? (
        <SignInCard />
      ) : (
        <>
          <div className="mt-4">
            <LaunchForm onLaunched={handleLaunched} />
          </div>

          {notice ? (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-[11px] leading-relaxed text-accent">
              <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 break-words">{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label={t("common.close")}
                className="shrink-0 text-accent/80 transition-colors hover:text-accent"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ) : null}

          <div className="mt-4 grid items-start gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
            <aside className="min-w-0">
              <Card className="min-w-0">
                <CardHeader className="flex-wrap items-center gap-2">
                  <CardTitle>{t("team.list.title")}</CardTitle>
                  <span className="text-[10px] text-faint">
                    {t("team.list.count", { count: runs.length })}
                  </span>
                </CardHeader>
                <CardContent className="min-w-0">
                  {runsQuery.isPending ? (
                    <RunListSkeleton />
                  ) : runsQuery.isError ? (
                    <ListError error={runsQuery.error} onRetry={() => void runsQuery.refetch()} />
                  ) : runs.length === 0 ? (
                    <ListEmpty />
                  ) : (
                    <RunList runs={runs} selectedRunId={activeRunId} onSelect={setSelectedRunId} />
                  )}
                </CardContent>
              </Card>
            </aside>

            <div className="min-w-0">
              <RunDetailPanel
                runId={activeRunId}
                run={detailQuery.data}
                isLoading={activeRunId !== null && detailQuery.isPending}
                error={detailQuery.isError ? detailQuery.error : null}
                onRetry={() => {
                  void detailQuery.refetch();
                  void runsQuery.refetch();
                }}
                onChanged={handleChanged}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function SignInCard() {
  const { t } = useI18n();
  return (
    <Card className="mt-4 min-w-0">
      <CardContent className="flex flex-col items-center justify-center px-5 py-12 text-center">
        <h2 className="text-sm font-medium text-foreground">{t("team.signIn.title")}</h2>
        <p className="mt-2 max-w-md text-[11px] leading-relaxed text-muted">
          {t("team.signIn.body")}
        </p>
        <Link href="/login" className={cn(buttonVariants({ size: "md" }), "mt-5")}>
          {t("team.signIn.action")}
        </Link>
      </CardContent>
    </Card>
  );
}

function ListEmpty() {
  const { t } = useI18n();
  return (
    <div className="min-w-0 px-1 py-6 text-center">
      <h3 className="text-xs font-medium text-foreground">{t("team.list.empty")}</h3>
      <p className="mt-1 text-[10px] leading-relaxed text-muted">{t("team.list.emptyBody")}</p>
    </div>
  );
}

function ListError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useI18n();
  const localized = localizeApiError(error, t);
  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-[11px] font-medium text-down">{t("team.list.error")}</p>
      <p className="break-words text-[10px] leading-relaxed text-faint">{localized.message}</p>
      <ApiErrorDetails details={localized.details} className="text-left" />
      <Button variant="outline" size="sm" onClick={onRetry}>
        <RefreshCw className="size-3.5" /> {t("team.list.retry")}
      </Button>
    </div>
  );
}
