"use client";

import { Button, Card, CardContent, CardHeader, CardTitle, cn, Label } from "@epoch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { type ApiErrorTranslate, localizeApiError } from "@/lib/api-error";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { gateKey, type TeamGate, type TeamGateInput } from "./format";
import { decideTeamGate, teamRunQuery } from "./queries";

const GATES: readonly TeamGate[] = ["hypothesis", "final"];

interface GateError {
  key: TranslationKey;
  message?: string;
}

function classifyGateError(error: unknown, t: ApiErrorTranslate): GateError {
  const localized = localizeApiError(error, t);
  if (localized.status === 401) return { key: "team.gateForm.unauthorized" };
  if (localized.status === 404) return { key: "team.gateForm.notFound" };
  return { key: "team.gateForm.failed", message: localized.message };
}

/**
 * Human gate decision.
 *
 * The API appends the decision to `run.result.gates` and never re-runs the
 * agents, so the copy says exactly that. A reason is mandatory and enforced
 * before the request so the audit trail can never get an unexplained decision.
 */
export function GateForm({
  runId,
  onDecided,
}: {
  runId: string;
  onDecided: (runId: string) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [gate, setGate] = useState<TeamGate>("hypothesis");
  const [approved, setApproved] = useState(true);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (input: TeamGateInput) => decideTeamGate(runId, input),
    onSuccess: (updated) => {
      queryClient.setQueryData(teamRunQuery(updated.runId).queryKey, updated);
      setReason("");
      setReasonError(null);
      setNotice(t("team.gateForm.success"));
      onDecided(updated.runId);
    },
  });

  function submit() {
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonError(t("team.gateForm.reasonRequired"));
      return;
    }
    setReasonError(null);
    setNotice(null);
    mutation.mutate({ gate, approved, reason: trimmed });
  }

  const error = mutation.isError ? classifyGateError(mutation.error, t) : null;

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-center gap-2">
        <div className="min-w-0">
          <CardTitle>{t("team.gateForm.title")}</CardTitle>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">
            {t("team.gateForm.subtitle")}
          </p>
        </div>
        <ShieldCheck className="size-4 shrink-0 text-accent" aria-hidden />
      </CardHeader>

      <CardContent className="space-y-3">
        <div>
          <span className="mb-1.5 block text-xs font-medium text-muted">
            {t("team.gateForm.gate")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {GATES.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={gate === value}
                onClick={() => setGate(value)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-[11px] transition-colors",
                  gate === value
                    ? "border-accent/50 bg-accent/10 text-accent"
                    : "border-border bg-transparent text-muted hover:text-foreground",
                )}
              >
                {t(gateKey(value))}
              </button>
            ))}
          </div>
        </div>

        <div>
          <Label htmlFor="team-gate-reason">{t("team.gateForm.reason")}</Label>
          <textarea
            id="team-gate-reason"
            rows={3}
            value={reason}
            disabled={mutation.isPending}
            placeholder={t("team.gateForm.reasonPlaceholder")}
            onChange={(event) => {
              setReason(event.target.value);
              if (reasonError) setReasonError(null);
            }}
            className="w-full resize-y rounded-md border border-border bg-background/60 px-3 py-2 text-sm leading-relaxed text-foreground outline-none transition-colors placeholder:text-faint focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20 disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>

        {reasonError ? (
          <p className="break-words text-[11px] leading-relaxed text-down">{reasonError}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={approved ? "accent" : "outline"}
            aria-pressed={approved}
            onClick={() => setApproved(true)}
            disabled={mutation.isPending}
          >
            <Check className="size-3.5" /> {t("team.gateForm.approve")}
          </Button>
          <Button
            size="sm"
            variant={approved ? "outline" : "danger"}
            aria-pressed={!approved}
            onClick={() => setApproved(false)}
            disabled={mutation.isPending}
          >
            <X className="size-3.5" /> {t("team.gateForm.reject")}
          </Button>
          <Button
            size="sm"
            className="ml-auto w-full sm:w-auto"
            onClick={submit}
            disabled={mutation.isPending}
          >
            {mutation.isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="size-3.5" />
            )}
            {mutation.isPending ? t("team.gateForm.submitting") : t("team.gateForm.submit")}
          </Button>
        </div>

        {notice ? (
          <p className="break-words rounded-md border border-accent/30 bg-accent/5 px-3 py-2 text-[10px] leading-relaxed text-accent">
            {notice}
          </p>
        ) : null}

        {error ? (
          <p className="break-words rounded-md border border-down/30 bg-down/5 px-3 py-2 text-[10px] leading-relaxed text-down">
            {t(error.key, error.message ? { message: error.message } : undefined)}
          </p>
        ) : null}

        <p className="border-t border-border/60 pt-2 text-[10px] leading-relaxed text-faint">
          {t("team.gateForm.note")}
        </p>
      </CardContent>
    </Card>
  );
}
