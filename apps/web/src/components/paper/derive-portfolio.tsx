"use client";

import { Button } from "@epoch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { ApiErrorDetails, ApiErrorText } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { derivePaperPortfolio, type PaperPortfolioSnapshot } from "@/lib/queries";
import { deriveErrorKey, tradingDayInstant } from "./format";
import { PaperNotice } from "./states";

interface DerivePortfolioBarProps {
  accountId: string;
  signedIn: boolean;
  /** Receives the freshly derived snapshot so the page can render it at once. */
  onDerived: (snapshot: PaperPortfolioSnapshot) => void;
}

/**
 * "Derive portfolio snapshot" action inside the account overview.
 *
 * The write is session-gated (the API answers 401 otherwise), so a signed-out
 * visitor gets a disabled button whose title says why instead of a request that
 * is bound to fail. Failures are classified by status — 401 sign in, 400 missing
 * evidence, 404 endpoint not deployed or account gone, anything else (including
 * a network error) retry — and the copy for each lives in the dictionary.
 *
 * A successful derivation is rendered immediately from the response (the
 * endpoint returns the stored snapshot), while the portfolio-snapshot and
 * account-evidence queries are invalidated so the card, both gates and the
 * overview recompute from the rows that were just written.
 */
export function DerivePortfolioBar({ accountId, signedIn, onDerived }: DerivePortfolioBarProps) {
  const { t, formatDate } = useI18n();
  const queryClient = useQueryClient();
  const [success, setSuccess] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const mutation = useMutation({
    mutationFn: () => derivePaperPortfolio(accountId),
    onSuccess: (result) => {
      setSuccess(
        t("paper.portfolio.derive.success", {
          date: formatDate(tradingDayInstant(result.snapshot.asOf), {
            timeZone: "UTC",
            dateStyle: "medium",
            // `formatDate` defaults to date+time; a trading day is a day, so the
            // time style is dropped explicitly (the same fix as the overview).
            timeStyle: undefined,
          }),
          count: result.snapshot.positions.length,
        }),
      );
      setWarnings(result.warnings);
      onDerived(result.snapshot);
      void queryClient.invalidateQueries({ queryKey: ["portfolio", "snapshot"] });
      void queryClient.invalidateQueries({ queryKey: ["paper", "account", accountId] });
    },
  });

  const localizedError = mutation.error ? localizeApiError(mutation.error, t) : null;
  const status = localizedError?.status ?? null;
  const errorTone = status === 401 || status === 404 ? "warning" : "error";

  function derive() {
    setSuccess(null);
    setWarnings([]);
    mutation.mutate();
  }

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          variant="accent"
          size="sm"
          className="shrink-0"
          onClick={derive}
          disabled={!signedIn || mutation.isPending}
          title={signedIn ? undefined : t("paper.portfolio.derive.signIn")}
        >
          <Sparkles className="size-3.5" />
          {mutation.isPending
            ? t("paper.portfolio.derive.pending")
            : t("paper.portfolio.derive.action")}
        </Button>
        <p className="min-w-0 flex-1 text-[10px] leading-relaxed text-faint">
          {signedIn ? t("paper.portfolio.derive.hint") : t("paper.portfolio.derive.signIn")}
        </p>
      </div>

      {success ? (
        <PaperNotice tone="success" onDismiss={() => setSuccess(null)}>
          {success}
        </PaperNotice>
      ) : null}

      {warnings.length > 0 ? (
        <PaperNotice tone="warning" onDismiss={() => setWarnings([])}>
          <span className="block">{t("paper.portfolio.derive.warnings")}</span>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {warnings.map((warning) => (
              <li key={warning} className="break-words">
                {warning}
              </li>
            ))}
          </ul>
        </PaperNotice>
      ) : null}

      {mutation.isError && mutation.error ? (
        <PaperNotice tone={errorTone} onDismiss={() => mutation.reset()}>
          {status === null ? (
            <ApiErrorText error={mutation.error} className="text-[10px] opacity-80" />
          ) : (
            <>
              <span className="block">{t(deriveErrorKey(status))}</span>
              <ApiErrorDetails details={localizedError?.details} className="opacity-80" />
            </>
          )}
        </PaperNotice>
      ) : null}
    </div>
  );
}
