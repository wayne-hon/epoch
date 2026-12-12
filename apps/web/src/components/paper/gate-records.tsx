"use client";

import { Badge, Button, Card, cn } from "@epoch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, FileCheck2, X } from "lucide-react";
import { useState } from "react";
import { ApiErrorDetails, ApiErrorText } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import type { PaperAccountDetail } from "@/lib/queries";
import { applyPaperGate } from "@/lib/queries";
import {
  applyGateErrorKey,
  checkLabelKey,
  checkValueText,
  gateChecksSummary,
  gateModeKey,
  gateStatusKey,
  gateTone,
  type PaperGateMode,
  strategyStateKey,
} from "./format";
import { PaperNotice } from "./states";

/** The gate record object of the detail response (`null` when never applied). */
type GateRecord = PaperAccountDetail["gateRecords"];

/**
 * Persisted GATE 02/03 records + the apply-gate write.
 *
 * Two different facts are shown side by side with the live verdict cards above:
 * `gates` says "this book would pass today", `gateRecords` says "this gate was
 * signed off and stored". Only the latter can be cited by a promotion, which is
 * why the card explicitly renders "尚未应用" for a never-applied gate instead of
 * leaving an empty space that looks like a failure.
 *
 * Applying recomputes the gate from the same stored rows, persists the verdict
 * and — only when the verdict is `passed` and the operator asked for it —
 * promotes the strategy. A 422 is not an error page: the verdict was still
 * stored, only the promotion was refused, and the copy says exactly that.
 */
export function GateRecordsSection({
  accountId,
  records,
}: {
  accountId: string;
  records: GateRecord;
}) {
  return (
    <div className="grid items-start gap-3 lg:grid-cols-2">
      <GateRecordCard accountId={accountId} mode="paper" record={records.paper} />
      <GateRecordCard accountId={accountId} mode="small_capital" record={records.smallCapital} />
    </div>
  );
}

function GateRecordCard({
  accountId,
  mode,
  record,
}: {
  accountId: string;
  mode: PaperGateMode;
  record: GateRecord["paper"];
}) {
  const { t, formatDate } = useI18n();
  const queryClient = useQueryClient();
  const [applyTransition, setApplyTransition] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "warning"; text: string } | null>(null);

  const mutation = useMutation({
    mutationFn: () => applyPaperGate(accountId, { gate: mode, applyTransition }),
    onSuccess: (result) => {
      const gateLabel = t(gateModeKey(mode));
      const status = t(gateStatusKey(result.status));
      if (result.transition) {
        const from = strategyStateKey(result.transition.from);
        const to = strategyStateKey(result.transition.to);
        setNotice({
          tone: "success",
          text: t("paper.gateRecords.successTransition", {
            gate: gateLabel,
            status,
            from: from ? t(from) : result.transition.from,
            to: to ? t(to) : result.transition.to,
          }),
        });
      } else {
        setNotice({
          tone: "success",
          text: t("paper.gateRecords.success", { gate: gateLabel, status }),
        });
      }
      // The stored record and the freshly computed verdict both move: refetch
      // the detail so the records, gates and overview agree with the write.
      void queryClient.invalidateQueries({ queryKey: ["paper", "account", accountId] });
    },
  });

  const localizedError = mutation.error ? localizeApiError(mutation.error, t) : null;
  const errorStatus = localizedError?.status ?? null;
  // A refused promotion (422) or a frozen platform (423) is a state, not a
  // transport failure: warn, do not paint it as a page error.
  const errorTone =
    errorStatus === 401 || errorStatus === 403 || errorStatus === 422 || errorStatus === 423
      ? "warning"
      : "error";

  const summary = record ? gateChecksSummary(record.checks) : null;

  return (
    <Card className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium tracking-tight text-foreground">
            {t("paper.gateRecords.title")} · {t(gateModeKey(mode))}
          </h3>
          <p className="mt-0.5 text-[10px] leading-relaxed text-muted">
            {t("paper.gateRecords.subtitle")}
          </p>
        </div>
        <Badge variant={record ? gateTone(record.status) : "outline"} className="shrink-0">
          {record ? t(gateStatusKey(record.status)) : t("paper.gateRecords.notApplied")}
        </Badge>
      </div>

      <div className="space-y-3 p-4">
        {record && summary ? (
          <>
            <p className="num text-[10px] text-faint">
              {t("paper.gateRecords.evaluatedAt", {
                time: formatDate(record.evaluatedAt),
              })}
            </p>
            <div>
              <h4 className="text-[10px] uppercase tracking-[0.14em] text-faint">
                {t("paper.gateRecords.checks")}
              </h4>
              <p className="mt-1 text-[10px] text-muted">
                {t("paper.gateRecords.checksSummary", {
                  passed: summary.passed,
                  total: summary.total,
                })}
              </p>
              <ul className="mt-1.5 space-y-1">
                {record.checks.map((check) => {
                  const labelKey = checkLabelKey(check.label);
                  return (
                    <li
                      key={check.label}
                      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-[10px]">
                        {check.passed ? (
                          <Check className="size-3 shrink-0 text-up" aria-hidden />
                        ) : (
                          <X className="size-3 shrink-0 text-down" aria-hidden />
                        )}
                        <span
                          className={cn(
                            "min-w-0 break-words",
                            check.passed ? "text-muted" : "text-foreground",
                          )}
                        >
                          {labelKey ? t(labelKey) : check.label}
                        </span>
                      </span>
                      <span className="num shrink-0 text-[10px] text-foreground">
                        {checkValueText(check.value, check.unit)}
                        <span className="text-faint">
                          {" "}
                          / {checkValueText(check.threshold, check.unit)}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </>
        ) : (
          <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{t("paper.gateRecords.none")}</span>
          </p>
        )}

        <div className="space-y-2 border-t border-border/60 pt-3">
          <label className="flex min-w-0 items-start gap-2 text-[10px] leading-relaxed text-muted">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 shrink-0 accent-accent"
              checked={applyTransition}
              onChange={(event) => setApplyTransition(event.target.checked)}
            />
            <span className="min-w-0 break-words">{t("paper.gateRecords.applyTransition")}</span>
          </label>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => {
                setNotice(null);
                mutation.mutate();
              }}
              disabled={mutation.isPending}
            >
              <FileCheck2 className="size-3.5" />
              {mutation.isPending
                ? t("paper.gateRecords.applyPending")
                : t("paper.gateRecords.apply")}
            </Button>
            <p className="min-w-0 flex-1 text-[10px] leading-relaxed text-faint">
              {t("paper.gateRecords.applyHint")}
            </p>
          </div>

          {notice ? (
            <PaperNotice tone={notice.tone} onDismiss={() => setNotice(null)}>
              {notice.text}
            </PaperNotice>
          ) : null}

          {mutation.isError && mutation.error ? (
            <PaperNotice tone={errorTone} onDismiss={() => mutation.reset()}>
              {errorStatus === null ? (
                <ApiErrorText error={mutation.error} className="text-[10px] opacity-80" />
              ) : (
                <>
                  <span className="block">{t(applyGateErrorKey(errorStatus))}</span>
                  <ApiErrorDetails details={localizedError?.details} className="opacity-80" />
                </>
              )}
            </PaperNotice>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
