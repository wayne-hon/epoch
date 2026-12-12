"use client";

import { Button, Card } from "@epoch/ui";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { ApiErrorDetails } from "./api-error-text";

/**
 * Generic page-level read failure.
 *
 * Pass `error` (the thrown value) whenever there is one: it is localised by
 * `localizeApiError` and the raw server sentence is folded underneath. `message`
 * stays for call sites that already have fully composed copy.
 */
export function ErrorState({
  title,
  message,
  error,
  onRetry,
}: {
  title?: string;
  message?: string;
  error?: unknown;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const localized = error === undefined ? null : localizeApiError(error, t);
  const body = message ?? localized?.message ?? t("common.feedDroppedBody");

  return (
    <Card className="mx-auto max-w-lg p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-down/30 bg-down/10">
        <AlertTriangle className="size-4 text-down" />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">
        {title ?? t("common.feedDropped")}
      </h2>
      <p className="mt-1.5 text-xs leading-relaxed text-muted">{body}</p>
      <ApiErrorDetails details={localized?.details} className="text-left" />
      {onRetry ? (
        <Button variant="outline" size="sm" className="mt-5" onClick={onRetry}>
          <RefreshCw className="size-3.5" /> {t("common.retry")}
        </Button>
      ) : null}
    </Card>
  );
}
