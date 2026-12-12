"use client";

import type { DailyReview, DailyReviewFields } from "@epoch/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Label,
  Skeleton,
} from "@epoch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  HardDrive,
  Loader2,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { apiErrorStatus, localizeApiError } from "@/lib/api-error";
import { authClient } from "@/lib/auth";
import {
  clearReviewDraft,
  emptyReviewFields,
  hasReviewContent,
  loadReviewDraft,
  saveReviewDraft,
  serializeReviewFields,
  shiftDateKey,
  todayDateKey,
} from "@/lib/daily";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { dailyReviewQuery, saveDailyReview } from "@/lib/queries";
import { ReviewHistory } from "./review-history";

const FIELDS: ReadonlyArray<{
  key: keyof DailyReviewFields;
  label: TranslationKey;
  placeholder: TranslationKey;
}> = [
  {
    key: "hits",
    label: "daily.review.hits.label",
    placeholder: "daily.review.hits.placeholder",
  },
  {
    key: "misses",
    label: "daily.review.misses.label",
    placeholder: "daily.review.misses.placeholder",
  },
  {
    key: "deviation",
    label: "daily.review.deviation.label",
    placeholder: "daily.review.deviation.placeholder",
  },
  {
    key: "constraints",
    label: "daily.review.constraints.label",
    placeholder: "daily.review.constraints.placeholder",
  },
];

/** Splits the server record's four fields out of the envelope, without inventing defaults. */
function fieldsOf(review: DailyReview | null): DailyReviewFields {
  return review ? review.review : emptyReviewFields();
}

/**
 * Post-market review form, persisted to the server.
 *
 * `GET /api/v1/daily/reviews?date=` seeds the form (public read) and
 * `PUT /api/v1/daily/reviews` saves it; both go through `lib/queries.ts`. The
 * local draft is only a fallback: it is written while typing so a failed or
 * blocked save never loses text, and it is deleted once the server has the
 * record. A signed-out visitor keeps working — the server answers 401 and the
 * form says so instead of pretending the record synced.
 */
export function ReviewForm() {
  const { t, formatDate } = useI18n();
  const queryClient = useQueryClient();
  const { data: session, isPending: sessionPending } = authClient.useSession();

  // The date is resolved after mount: rendering the visitor's local day during
  // SSR would bake the server timezone into the first paint.
  const [today, setToday] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [fields, setFields] = useState<DailyReviewFields | null>(null);
  const [baseline, setBaseline] = useState<DailyReview | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  const dateRef = useRef<string | null>(null);
  const seedRef = useRef("");
  const draftSignatureRef = useRef("");

  const review = useQuery({ ...dailyReviewQuery(date ?? ""), enabled: date !== null });

  useEffect(() => {
    const key = todayDateKey();
    setToday(key);
    setDate(key);
  }, []);

  useEffect(() => {
    dateRef.current = date;
  }, [date]);

  // Seed the form once per (date, server revision, load outcome). Server record
  // wins over the draft: after signing in, the server is the source of truth.
  useEffect(() => {
    if (!date || review.isPending) return;
    const server = review.data?.review ?? null;
    const seedKey = `${date}|${server?.updatedAt ?? "none"}|${review.isError ? "error" : "ok"}`;
    if (seedRef.current === seedKey) return;
    seedRef.current = seedKey;

    const localDraft = loadReviewDraft(date);
    const next = server ? server.review : (localDraft?.fields ?? emptyReviewFields());
    setBaseline(server);
    setLastSavedAt(server?.updatedAt ?? null);
    setFields(next);
    draftSignatureRef.current = serializeReviewFields(next);
  }, [date, review.isPending, review.isError, review.data]);

  // Debounced draft autosave. The draft key always says "draft" so a stale entry
  // is never mistaken for the persisted record.
  useEffect(() => {
    if (!date || !fields) return;
    const signature = serializeReviewFields(fields);
    if (signature === draftSignatureRef.current) return;
    const timer = window.setTimeout(() => {
      draftSignatureRef.current = signature;
      saveReviewDraft(date, fields);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [date, fields]);

  const mutation = useMutation({
    mutationFn: (input: { date: string; fields: DailyReviewFields }) =>
      saveDailyReview({ reviewDate: input.date, market: "cn", plan: [], review: input.fields }),
    onSuccess: (saved, input) => {
      queryClient.setQueryData(dailyReviewQuery(input.date).queryKey, { review: saved });
      void queryClient.invalidateQueries({ queryKey: ["daily-review", input.date] });
      // The history list gained (or re-dated) a row: refetch the whole prefix.
      void queryClient.invalidateQueries({ queryKey: ["daily-review", "history"] });
      clearReviewDraft(input.date);
      if (input.date !== dateRef.current) return;
      seedRef.current = `${input.date}|${saved.updatedAt}|ok`;
      draftSignatureRef.current = serializeReviewFields(saved.review);
      setBaseline(saved);
      setLastSavedAt(saved.updatedAt);
    },
    onError: (_error, input) => {
      // Never lose the text, whatever the server said: keep the draft.
      saveReviewDraft(input.date, input.fields);
    },
  });

  const baselineFields = fieldsOf(baseline);
  const dirty = fields
    ? serializeReviewFields(fields) !== serializeReviewFields(baselineFields)
    : false;
  const hasContent = fields ? hasReviewContent(fields) : false;
  const unauthorized = apiErrorStatus(mutation.error) === 401;
  const saveError = mutation.error ? localizeApiError(mutation.error, t) : null;

  function update(field: keyof DailyReviewFields, value: string) {
    setFields((current) => (current ? { ...current, [field]: value } : current));
  }

  function changeDate(next: string) {
    if (!next || next === date) return;
    mutation.reset();
    setDate(next);
    setFields(null);
    setBaseline(null);
    setLastSavedAt(null);
    seedRef.current = "";
  }

  function save() {
    if (!date || !fields || mutation.isPending) return;
    mutation.mutate({ date, fields });
  }

  function clear() {
    if (!date) return;
    mutation.reset();
    clearReviewDraft(date);
    const blank = emptyReviewFields();
    setFields(blank);
    draftSignatureRef.current = serializeReviewFields(blank);
  }

  const timeFormat = { dateStyle: undefined, timeStyle: "medium" } as const;
  function statusText(): string {
    if (!fields) return t("daily.review.loading");
    if (dirty) return t("daily.review.dirty");
    if (lastSavedAt) return t("daily.review.saved", { time: formatDate(lastSavedAt, timeFormat) });
    return t("daily.review.emptyNote");
  }
  const status = statusText();

  return (
    <div className="min-w-0 space-y-4">
      <Card className="min-w-0">
        <CardHeader className="flex-wrap items-start gap-2">
          <div className="min-w-0">
            <CardTitle>{t("daily.review.title")}</CardTitle>
            <p className="mt-1 text-xs leading-relaxed text-muted">{t("daily.review.subtitle")}</p>
          </div>
          <Badge variant={baseline ? "accent" : "outline"} className="max-w-full shrink-0 gap-1">
            {baseline ? <Cloud className="size-3" /> : <HardDrive className="size-3" />}
            {baseline
              ? t("daily.review.serverBadge")
              : hasContent
                ? t("daily.review.draftBadge")
                : t("daily.review.notSaved")}
          </Badge>
        </CardHeader>

        <CardContent className="space-y-4">
          {sessionPending || session ? null : (
            <p className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-[10px] leading-relaxed text-warning">
              {t("daily.review.signInHint")}{" "}
              <Link href="/login" className="underline underline-offset-2 hover:text-warning/80">
                {t("common.signIn")}
              </Link>
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              disabled={!date || mutation.isPending}
              onClick={() => date && changeDate(shiftDateKey(date, -1))}
            >
              <ChevronLeft className="size-3.5" /> {t("daily.review.prev")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!date || date === today || mutation.isPending}
              onClick={() => today && changeDate(today)}
            >
              {t("daily.review.today")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!date || mutation.isPending}
              onClick={() => date && changeDate(shiftDateKey(date, 1))}
            >
              {t("daily.review.next")} <ChevronRight className="size-3.5" />
            </Button>
          </div>

          <div>
            <Label htmlFor="daily-review-date">{t("daily.review.date")}</Label>
            <input
              id="daily-review-date"
              type="date"
              value={date ?? ""}
              onChange={(event) => changeDate(event.target.value)}
              className="num h-9 w-full max-w-[12rem] rounded-md border border-border bg-background/60 px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20"
            />
          </div>

          {review.isError && review.error ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2">
              <p className="min-w-0 text-[10px] leading-relaxed text-warning">
                {t("daily.review.loadError")}
              </p>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => void review.refetch()}
              >
                <RefreshCw className="size-3.5" /> {t("daily.review.retry")}
              </Button>
            </div>
          ) : null}

          {!fields ? (
            <div className="space-y-3">
              {FIELDS.map((field) => (
                <div key={field.key}>
                  <div className="mb-1.5 h-3 w-16 rounded bg-panel/50" />
                  <Skeleton className="h-20 w-full" />
                </div>
              ))}
            </div>
          ) : (
            FIELDS.map((field) => (
              <div key={field.key}>
                <Label htmlFor={`daily-review-${field.key}`}>{t(field.label)}</Label>
                <textarea
                  id={`daily-review-${field.key}`}
                  rows={3}
                  value={fields[field.key]}
                  placeholder={t(field.placeholder)}
                  onChange={(event) => update(field.key, event.target.value)}
                  className="w-full resize-y rounded-md border border-border bg-background/60 px-3 py-2 text-sm leading-relaxed text-foreground outline-none transition-colors placeholder:text-faint focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20"
                />
              </div>
            ))
          )}

          {mutation.isError && mutation.error ? (
            <div className="rounded-md border border-down/30 bg-down/5 px-3 py-2">
              <p className="break-words text-[10px] leading-relaxed text-down">
                {unauthorized
                  ? t("daily.review.unauthorized")
                  : t("daily.review.saveFailed", { message: saveError?.message ?? "" })}
              </p>
              <ApiErrorDetails details={saveError?.details} className="text-left" />
              {unauthorized ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  disabled={mutation.isPending}
                  onClick={save}
                >
                  <RefreshCw className="size-3.5" /> {t("daily.review.retry")}
                </Button>
              )}
            </div>
          ) : null}
        </CardContent>

        <CardFooter className="flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 text-[11px] text-muted">{status}</div>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="outline" size="sm" onClick={clear} disabled={!fields || !hasContent}>
              <Trash2 className="size-3.5" /> {t("daily.review.clear")}
            </Button>
            <Button size="sm" onClick={save} disabled={!fields || !dirty || mutation.isPending}>
              {mutation.isPending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Save className="size-3.5" />
              )}
              {mutation.isPending ? t("daily.review.saving") : t("daily.review.save")}
            </Button>
          </div>
        </CardFooter>
      </Card>

      <ReviewHistory selectedDate={date} onSelect={changeDate} />
    </div>
  );
}
