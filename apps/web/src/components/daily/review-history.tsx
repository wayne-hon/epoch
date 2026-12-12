"use client";

import type { DailyReview } from "@epoch/core";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, cn, Skeleton } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, RefreshCw } from "lucide-react";
import { parseDateKey } from "@/lib/daily";
import { useI18n } from "@/lib/i18n";
import { dailyReviewHistoryQuery } from "@/lib/queries";

/** How many recent days the history card asks for; also the cap it advertises. */
export const REVIEW_HISTORY_LIMIT = 30;

/**
 * Recent-review history for the /daily workflow.
 *
 * The list is the switchboard for the review form: one click loads that day's
 * record instead of stepping through the date field one day at a time. It
 * renders the three states itself (loading / empty / error) and never takes the
 * page down — a broken history request only disables history.
 */
export function ReviewHistory({
  selectedDate,
  onSelect,
}: {
  selectedDate: string | null;
  onSelect: (date: string) => void;
}) {
  const { t, formatNumber } = useI18n();
  const history = useQuery(dailyReviewHistoryQuery(REVIEW_HISTORY_LIMIT));

  // `localeCompare` on `YYYY-MM-DD` is chronological; sorting here keeps the UI
  // newest-first even if a future page size or endpoint reorders the payload.
  const reviews = history.data
    ? [...history.data.reviews].sort((a, b) => b.reviewDate.localeCompare(a.reviewDate))
    : [];

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-start gap-2">
        <div className="min-w-0">
          <CardTitle>{t("daily.history.title")}</CardTitle>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {t("daily.history.subtitle", { count: formatNumber(REVIEW_HISTORY_LIMIT) })}
          </p>
        </div>
        <CalendarClock className="mt-0.5 size-4 shrink-0 text-faint" />
      </CardHeader>

      <CardContent className="p-0">
        {history.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
            <p className="min-w-0 break-words text-[11px] leading-relaxed text-warning">
              {t("daily.history.error")}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => void history.refetch()}
            >
              <RefreshCw className="size-3.5" /> {t("daily.history.retry")}
            </Button>
          </div>
        ) : history.isPending ? (
          <div className="space-y-2 px-5 py-4" aria-busy="true">
            {Array.from({ length: 3 }).map((_, index) => (
              <Skeleton key={index} className="h-11 w-full rounded-lg" />
            ))}
          </div>
        ) : reviews.length === 0 ? (
          <p className="px-5 py-5 text-[11px] leading-relaxed text-faint">
            {t("daily.history.empty")}
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {reviews.map((review) => (
              <ReviewHistoryRow
                key={review.id}
                review={review}
                selected={review.reviewDate === selectedDate}
                onSelect={onSelect}
              />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function ReviewHistoryRow({
  review,
  selected,
  onSelect,
}: {
  review: DailyReview;
  selected: boolean;
  onSelect: (date: string) => void;
}) {
  const { t, formatDate } = useI18n();
  // A `YYYY-MM-DD` key parsed as `new Date(key)` is UTC midnight, which shows as
  // the previous day west of Greenwich; parse it in the local calendar instead.
  const day = parseDateKey(review.reviewDate) ?? review.reviewDate;
  const hits = review.review.hits.trim();

  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={() => onSelect(review.reviewDate)}
        aria-current={selected ? "true" : undefined}
        aria-label={
          selected ? `${review.reviewDate} · ${t("daily.history.current")}` : review.reviewDate
        }
        className={cn(
          "flex w-full min-w-0 flex-col gap-1 px-5 py-2.5 text-left transition-colors hover:bg-panel/40 focus-visible:bg-panel/40 focus-visible:outline-none",
          selected && "bg-panel/40",
        )}
      >
        <span className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <span className="num min-w-0 truncate text-[12px] text-foreground">
            {formatDate(day, { dateStyle: "medium", timeStyle: undefined })}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {selected ? (
              <Badge variant="accent" className="gap-1">
                <CalendarClock className="size-3" />
                {t("daily.history.current")}
              </Badge>
            ) : null}
            <Badge variant={review.authorId ? "accent" : "outline"}>
              {review.authorId ? t("daily.history.badge.server") : t("daily.history.badge.system")}
            </Badge>
          </span>
        </span>
        <span className={cn("min-w-0 truncate text-[10px]", hits ? "text-muted" : "text-faint")}>
          {hits || t("daily.history.noHits")}
        </span>
      </button>
    </li>
  );
}
