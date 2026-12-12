"use client";

import { Badge, Button, cn, Input, Label } from "@epoch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Lock, Unlock } from "lucide-react";
import { type FormEvent, useState } from "react";
import { ApiErrorDetails, ApiErrorText } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { freezeRisk, type RiskStatus, resetRisk } from "@/lib/queries";
import { killSwitchErrorKey, killSwitchKey, killSwitchTone } from "./format";
import { RiskNotice, RiskPanel } from "./states";

/**
 * The KILL SWITCH card: current state + the one write that changes it.
 *
 * Reads come from the page's `GET /api/v1/risk` query; this card owns the two
 * mutations. Both freeze and reset require a written reason (the API rejects an
 * empty one with 400), so the same reason field drives both actions and a
 * successful call invalidates the status query instead of guessing the new
 * state locally.
 *
 * Failures are classified by status: 401 sign in, 403 「需要 approver 权限」,
 * 400 the reason was refused. The button is never pre-disabled on "not signed
 * in", because an auth-less local boot (`auth: null`) is trusted by the API and
 * must stay operable from the browser.
 */
export function KillSwitchCard({ status }: { status: RiskStatus }) {
  const { t, formatDate } = useI18n();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [issue, setIssue] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "warning"; text: string } | null>(null);

  const { killSwitch } = status;
  const frozen = killSwitch.frozen;

  const mutation = useMutation({
    mutationFn: (input: { action: "freeze" | "reset"; reason: string }) =>
      input.action === "freeze" ? freezeRisk(input.reason) : resetRisk(input.reason),
    onSuccess: (result, variables) => {
      const message =
        variables.action === "freeze"
          ? result.changed
            ? t("risk.killSwitch.freezeSuccess", { reason: variables.reason })
            : t("risk.killSwitch.noopFrozen")
          : result.changed
            ? t("risk.killSwitch.resetSuccess", { reason: variables.reason })
            : t("risk.killSwitch.noopArmed");
      setNotice({ tone: result.changed ? "success" : "warning", text: message });
      setReason("");
      void queryClient.invalidateQueries({ queryKey: ["risk", "status"] });
    },
  });

  const localizedError = mutation.error ? localizeApiError(mutation.error, t) : null;
  const errorStatus = localizedError?.status ?? null;
  const errorTone = errorStatus === 401 || errorStatus === 403 ? "warning" : "error";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = reason.trim();
    if (!trimmed) {
      setIssue(t("risk.killSwitch.reasonInvalid"));
      return;
    }
    setIssue(null);
    setNotice(null);
    mutation.mutate({ action: frozen ? "reset" : "freeze", reason: trimmed });
  }

  return (
    <RiskPanel
      title={t("risk.killSwitch.title")}
      subtitle={t("risk.killSwitch.subtitle")}
      aside={
        <Badge variant={killSwitchTone(frozen)} className="shrink-0 gap-1">
          {frozen ? <Lock className="size-3" /> : <Unlock className="size-3" />}
          {t(killSwitchKey(frozen))}
        </Badge>
      }
    >
      <div className="space-y-4">
        <p
          className={cn(
            "rounded-lg border px-3 py-2 text-[11px] leading-relaxed break-words",
            frozen
              ? "border-down/30 bg-down/10 text-down"
              : "border-border/60 bg-panel/20 text-muted",
          )}
        >
          {frozen ? t("risk.killSwitch.frozenNote") : t("risk.killSwitch.armedNote")}
        </p>

        <dl className="grid gap-2 sm:grid-cols-3">
          <div className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5">
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">
              {t("risk.killSwitch.reason")}
            </dt>
            <dd className="mt-0.5 break-words text-[11px] leading-relaxed text-foreground">
              {killSwitch.reason ?? t("risk.killSwitch.reasonNone")}
            </dd>
          </div>
          <div className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5">
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">
              {t("risk.killSwitch.since")}
            </dt>
            <dd className="num mt-0.5 truncate text-[11px] text-foreground">
              {frozen && killSwitch.since
                ? formatDate(killSwitch.since)
                : t("risk.killSwitch.sinceNone")}
            </dd>
          </div>
          <div className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5">
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">
              {t("risk.killSwitch.actor")}
            </dt>
            <dd className="mt-0.5 break-words text-[11px] text-foreground">
              {killSwitch.actorId ?? t("risk.killSwitch.actorNone")}
            </dd>
          </div>
        </dl>

        <form onSubmit={submit} className="space-y-2">
          <div>
            <Label htmlFor="kill-switch-reason">{t("risk.killSwitch.reasonLabel")}</Label>
            <Input
              id="kill-switch-reason"
              value={reason}
              maxLength={500}
              placeholder={t("risk.killSwitch.reasonPlaceholder")}
              onChange={(event) => {
                setReason(event.target.value);
                setIssue(null);
              }}
              aria-invalid={issue !== null}
            />
          </div>
          {issue ? (
            <p className="text-[10px] leading-relaxed text-down" role="alert">
              {issue}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button
              type="submit"
              variant={frozen ? "outline" : "danger"}
              size="sm"
              disabled={mutation.isPending}
            >
              {frozen ? <Unlock className="size-3.5" /> : <Lock className="size-3.5" />}
              {mutation.isPending
                ? frozen
                  ? t("risk.killSwitch.resetting")
                  : t("risk.killSwitch.freezing")
                : frozen
                  ? t("risk.killSwitch.reset")
                  : t("risk.killSwitch.freeze")}
            </Button>
            <p className="min-w-0 flex-1 text-[10px] leading-relaxed text-faint">
              {t("risk.footer.note")}
            </p>
          </div>
        </form>

        {notice ? (
          <RiskNotice tone={notice.tone} onDismiss={() => setNotice(null)}>
            {notice.text}
          </RiskNotice>
        ) : null}

        {mutation.isError && mutation.error ? (
          <RiskNotice tone={errorTone} onDismiss={() => mutation.reset()}>
            {errorStatus === null ? (
              <ApiErrorText error={mutation.error} className="text-[10px] opacity-80" />
            ) : (
              <>
                <span className="block">{t(killSwitchErrorKey(errorStatus))}</span>
                <ApiErrorDetails details={localizedError?.details} className="opacity-80" />
              </>
            )}
          </RiskNotice>
        ) : null}

        <p className="text-[10px] leading-relaxed text-faint">
          {t("risk.killSwitch.checkedAt", { time: formatDate(status.checkedAt) })}
        </p>
      </div>
    </RiskPanel>
  );
}
