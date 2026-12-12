"use client";

import { Badge, buttonVariants, cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Info } from "lucide-react";
import Link from "next/link";
import { API_URL, ApiClientError } from "@/lib/api";
import { authClient } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { agentSessionBudgetQuery, usageQuery } from "@/lib/queries";
import { EventPanel } from "./event-panel";
import { usageBreakdown, usageErrorDetailKey } from "./format";
import { RolePanel } from "./role-panel";
import { SessionPanel } from "./session-panel";
import { UsageError, UsagePageSkeleton, UsageSignInCard } from "./states";
import { TotalsStrip } from "./totals-strip";

/** Sessions covered by one read; the API caps `limit` at 100. */
const USAGE_LIMIT = 20;

/**
 * Cost report (`/usage`).
 *
 * One read model (`GET /api/v1/agent/usage`) drives three independent blocks:
 * totals + budget, by-role attribution, sessions and the recent-event audit
 * trail. The page is account-scoped, so a signed-out visitor gets one explicit
 * sign-in card; `byRole`/`events` may be missing while the API extension rolls
 * out and each block then says 暂不可用 instead of failing the page.
 */
export function UsageView() {
  const { t, locale } = useI18n();
  const { data: session, isPending: sessionPending } = authClient.useSession();
  const signedOut = !sessionPending && !session;

  const reportQuery = useQuery({ ...usageQuery(USAGE_LIMIT), enabled: !signedOut });
  const report = reportQuery.data ?? null;
  const newestSession = report?.sessions[0] ?? null;

  // Budget lives on the session detail contract, not on the usage report; it is
  // a hint, so a failed read hides the line instead of failing the page.
  const budgetQuery = useQuery({
    ...agentSessionBudgetQuery(newestSession?.id ?? null),
    enabled: !signedOut && newestSession !== null,
  });

  const unauthorized =
    reportQuery.error instanceof ApiClientError && reportQuery.error.status === 401;
  const errorStatus = reportQuery.error instanceof ApiClientError ? reportQuery.error.status : null;
  const errorDetailKey = usageErrorDetailKey(errorStatus);
  const breakdown = usageBreakdown(report);
  const budgetLoading = newestSession !== null && budgetQuery.isPending;
  const budgetError = newestSession !== null && budgetQuery.isError;

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow">{t("usage.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("usage.title")}
          </h1>
          <p className="mt-2 max-w-3xl text-xs leading-relaxed text-muted sm:text-sm">
            {t("usage.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 shrink-0 gap-1.5 px-2.5">
          {t("usage.badge")}
        </Badge>
      </header>

      <div className="mt-5 space-y-4">
        {sessionPending ? (
          <UsagePageSkeleton />
        ) : signedOut || unauthorized ? (
          <UsageSignInCard title={t("usage.signIn.title")} body={t("usage.signIn.body")} />
        ) : reportQuery.isPending ? (
          <UsagePageSkeleton />
        ) : reportQuery.isError ? (
          <UsageError
            title={t("usage.error.title")}
            detail={errorDetailKey ? t(errorDetailKey) : null}
            error={reportQuery.error}
            onRetry={() => void reportQuery.refetch()}
          />
        ) : report ? (
          <>
            <TotalsStrip
              report={report}
              budget={budgetQuery.data ?? null}
              budgetLoading={budgetLoading}
              budgetError={budgetError}
              sessionTitle={newestSession?.title}
            />
            <RolePanel report={report} />
            <SessionPanel report={report} />
            <EventPanel report={report} />
            {breakdown.total === 0 && report.sessions.length === 0 ? (
              <p className="px-1 text-[10px] leading-relaxed text-faint">{t("usage.empty.body")}</p>
            ) : null}
          </>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
            <Info className="mt-px size-3 shrink-0" aria-hidden />
            {t("usage.footer.note")}
          </p>
          <Link
            href={`${API_URL}/docs?lang=${locale}`}
            target="_blank"
            rel="noreferrer"
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "h-auto shrink-0 gap-1 px-1.5 py-1 text-[10px] text-accent hover:underline",
            )}
          >
            <BookOpen className="size-3" />
            {t("usage.footer.apiDocs")}
          </Link>
        </div>
      </div>
    </div>
  );
}
