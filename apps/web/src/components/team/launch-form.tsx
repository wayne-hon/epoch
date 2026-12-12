"use client";

import type { TeamRunResult } from "@epoch/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from "@epoch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Loader2, Play } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { type ApiErrorTranslate, localizeApiError } from "@/lib/api-error";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { isUuid } from "./format";
import { launchTeamRun } from "./queries";

interface FormError {
  key: TranslationKey;
  message?: string;
}

function classifyLaunchError(error: unknown, t: ApiErrorTranslate): FormError {
  const localized = localizeApiError(error, t);
  if (localized.status === 401) return { key: "team.launch.unauthorized" };
  if (localized.status === 503) return { key: "team.launch.unavailable" };
  return { key: "team.launch.failed", message: localized.message };
}

/**
 * Starts a persisted team run.
 *
 * The optional hypothesis id is validated client-side against the API's UUID
 * contract, so a typo produces local copy instead of a 400. Auth and
 * "no real model configured" (503) are surfaced explicitly rather than as a
 * generic failure.
 */
export function LaunchForm({ onLaunched }: { onLaunched: (run: TeamRunResult) => void }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState("");
  const [hypothesisId, setHypothesisId] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (input: { question: string; hypothesisId?: string }) => launchTeamRun(input),
    onSuccess: (run) => {
      void queryClient.invalidateQueries({ queryKey: ["team-runs"] });
      void queryClient.invalidateQueries({ queryKey: ["team-run", run.runId] });
      onLaunched(run);
    },
  });

  function submit() {
    const trimmedQuestion = question.trim();
    const trimmedHypothesis = hypothesisId.trim();
    if (!trimmedQuestion) {
      setFieldError(t("team.launch.invalidQuestion"));
      return;
    }
    if (trimmedHypothesis && !isUuid(trimmedHypothesis)) {
      setFieldError(t("team.launch.invalidHypothesis"));
      return;
    }
    setFieldError(null);
    mutation.mutate(
      trimmedHypothesis
        ? { question: trimmedQuestion, hypothesisId: trimmedHypothesis }
        : { question: trimmedQuestion },
    );
  }

  const error = mutation.isError ? classifyLaunchError(mutation.error, t) : null;
  const unavailable = error?.key === "team.launch.unavailable";
  const unauthorized = error?.key === "team.launch.unauthorized";

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-start gap-2">
        <div className="min-w-0">
          <CardTitle>{t("team.launch.title")}</CardTitle>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
            {t("team.launch.subtitle")}
          </p>
        </div>
        <Badge variant="outline" className="max-w-full shrink-0 gap-1">
          <FlaskConical className="size-3" />
          {t("team.eyebrow")}
        </Badge>
      </CardHeader>

      <CardContent>
        <form
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_15rem_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="min-w-0 sm:col-span-2 lg:col-span-1">
            <Label htmlFor="team-question">{t("team.launch.question")}</Label>
            <textarea
              id="team-question"
              rows={2}
              value={question}
              disabled={mutation.isPending}
              placeholder={t("team.launch.questionPlaceholder")}
              onChange={(event) => {
                setQuestion(event.target.value);
                if (fieldError) setFieldError(null);
              }}
              className="w-full resize-y rounded-md border border-border bg-background/60 px-3 py-2 text-sm leading-relaxed text-foreground outline-none transition-colors placeholder:text-faint focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>

          <div className="min-w-0">
            <Label htmlFor="team-hypothesis">{t("team.launch.hypothesisId")}</Label>
            <Input
              id="team-hypothesis"
              value={hypothesisId}
              disabled={mutation.isPending}
              placeholder={t("team.launch.hypothesisIdPlaceholder")}
              onChange={(event) => {
                setHypothesisId(event.target.value);
                if (fieldError) setFieldError(null);
              }}
            />
            <p className="mt-1 text-[10px] leading-relaxed text-faint">
              {t("team.launch.hypothesisIdHint")}
            </p>
          </div>

          <div className="flex items-end sm:col-span-2 lg:col-span-1">
            <Button
              type="submit"
              variant="accent"
              disabled={mutation.isPending}
              className="w-full sm:w-auto"
            >
              {mutation.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Play className="size-4" />
              )}
              {mutation.isPending ? t("team.launch.running") : t("team.launch.submit")}
            </Button>
          </div>
        </form>

        {fieldError ? (
          <p className="mt-2 break-words text-[11px] leading-relaxed text-down">{fieldError}</p>
        ) : null}

        {error ? (
          <div
            className={
              unavailable
                ? "mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2"
                : "mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-down/30 bg-down/5 px-3 py-2"
            }
          >
            <p
              className={
                unavailable
                  ? "min-w-0 break-words text-[10px] leading-relaxed text-warning"
                  : "min-w-0 break-words text-[10px] leading-relaxed text-down"
              }
            >
              {t(error.key, error.message ? { message: error.message } : undefined)}
            </p>
            {unauthorized ? (
              <Link
                href="/login"
                className="shrink-0 text-[10px] underline underline-offset-2 hover:text-foreground"
              >
                {t("common.signIn")}
              </Link>
            ) : null}
          </div>
        ) : null}
      </CardContent>

      <CardFooter className="flex-wrap gap-2 text-[10px] leading-relaxed text-faint">
        <span className="min-w-0 break-words">{t("team.launch.demoNote")}</span>
      </CardFooter>
    </Card>
  );
}
