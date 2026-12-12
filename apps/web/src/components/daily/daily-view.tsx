"use client";

import { cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { ErrorState } from "@/components/ui/error-state";
import { useI18n } from "@/lib/i18n";
import { instrumentsQuery, overviewQuery } from "@/lib/queries";
import { PreMarketPanel, PreMarketSkeleton } from "./pre-market-panel";
import { ReviewForm } from "./review-form";

/**
 * Daily workflow page: pre-market checklist on the left, post-market review on
 * the right. The checklist reads the shared query cache; the review reads and
 * writes `/api/v1/daily/reviews` through `lib/queries.ts`. The two halves fail
 * independently — a broken review request never hides the checklist.
 */
export function DailyView() {
  const { t, formatDate } = useI18n();
  const overview = useQuery(overviewQuery("cn"));
  const instruments = useQuery(instrumentsQuery({ market: "cn", limit: 200 }));
  const isFetching = overview.isFetching || instruments.isFetching;

  function refresh() {
    void overview.refetch();
    void instruments.refetch();
  }

  return (
    <div className="page-shell py-8 lg:py-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow">{t("daily.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-[2.5rem]">
            {t("daily.title")}
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">{t("daily.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-faint">
          {overview.data ? (
            <span className="num">
              {t("daily.updated", { time: formatDate(overview.data.asOf) })}
            </span>
          ) : (
            <Skeleton className="h-3 w-32" />
          )}
          <button
            type="button"
            onClick={refresh}
            aria-label={t("daily.refresh")}
            title={t("daily.refresh")}
            className="grid size-7 shrink-0 place-items-center rounded-md border border-border/60 text-muted transition-colors hover:bg-panel/50 hover:text-foreground"
          >
            <RefreshCw className={cn("size-3.5", isFetching && "animate-spin")} />
          </button>
        </div>
      </header>

      <div className="mt-6 grid min-w-0 items-start gap-4 lg:grid-cols-2">
        <div className="min-w-0">
          {overview.isError ? (
            <ErrorState title={t("daily.error.title")} error={overview.error} onRetry={refresh} />
          ) : overview.isPending ? (
            <PreMarketSkeleton />
          ) : (
            <PreMarketPanel
              overview={overview.data}
              universe={instruments.data?.instruments}
              universePending={instruments.isPending}
            />
          )}
        </div>

        <ReviewForm />
      </div>
    </div>
  );
}
