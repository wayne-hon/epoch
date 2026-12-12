"use client";

import { Badge, buttonVariants, cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Info } from "lucide-react";
import Link from "next/link";
import { API_URL, ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { riskStatusQuery } from "@/lib/queries";
import { CheckPanel } from "./check-panel";
import { KillSwitchCard } from "./kill-switch-card";
import { LimitsCard } from "./limits-card";
import { RiskError, RiskPageSkeleton, RiskSignInCard } from "./states";

/**
 * Risk runtime page (`/risk`).
 *
 * One privileged read (`GET /api/v1/risk`) drives the whole page: the kill-switch
 * card (with the freeze/reset writes), the limits table and the pure pre-trade
 * check form. The read is never gated on a client-side session: an auth-less
 * local boot (`auth: null`) is trusted by the API and must stay usable, so the
 * page keys off the API's own 401 instead of `useSession`.
 */
export function RiskView() {
  const { t, locale } = useI18n();
  const query = useQuery(riskStatusQuery());
  const status = query.data;

  const unauthorized = query.error instanceof ApiClientError && query.error.status === 401;

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow">{t("risk.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("risk.title")}
          </h1>
          <p className="mt-2 max-w-3xl text-xs leading-relaxed text-muted sm:text-sm">
            {t("risk.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 shrink-0 gap-1.5 px-2.5">
          {t("risk.badge")}
        </Badge>
      </header>

      <div className="mt-5 space-y-4">
        {query.isPending ? (
          <RiskPageSkeleton />
        ) : unauthorized ? (
          <RiskSignInCard
            title={t("risk.signIn.title")}
            body={t("risk.signIn.body")}
            actionLabel={t("risk.signIn.action")}
          />
        ) : query.isError ? (
          <RiskError
            title={t("risk.error.title")}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : status ? (
          <div className="space-y-4">
            <div className="grid items-start gap-3 lg:grid-cols-2">
              <KillSwitchCard status={status} />
              <LimitsCard limits={status.limits} />
            </div>
            <CheckPanel />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
            <Info className="mt-px size-3 shrink-0" aria-hidden />
            {t("risk.footer.note")}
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
            {t("risk.apiDocs")}
          </Link>
        </div>
      </div>
    </div>
  );
}
