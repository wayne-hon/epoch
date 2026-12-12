"use client";

import { cn } from "@epoch/ui";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";

/**
 * Folded disclosure for the API's original sentence.
 *
 * The primary message is always localized copy; the server's raw sentence is
 * kept one click away so a misclassified error stays diagnosable without putting
 * English (or a JSON body) in the user's face.
 */
export function ApiErrorDetails({
  details,
  className,
}: {
  details: string | null | undefined;
  className?: string;
}) {
  const { t } = useI18n();
  if (!details || details.trim().length === 0) return null;

  return (
    <details className={cn("mt-1 text-[10px] leading-relaxed", className)}>
      <summary className="cursor-pointer select-none text-faint transition-colors hover:text-muted">
        {t("errors.SERVER_DETAIL")}
      </summary>
      <p className="mt-1 break-words font-mono text-[10px] leading-relaxed text-faint">{details}</p>
    </details>
  );
}

/**
 * Localized API error + the folded server detail, as one inline block.
 *
 * Every component that used to render `error.message` uses this (or
 * {@link ApiErrorDetails} next to its own paragraph), which is what keeps raw
 * API English out of the UI.
 */
export function ApiErrorText({ error, className }: { error: unknown; className?: string }) {
  const { t } = useI18n();
  const localized = localizeApiError(error, t);

  return (
    <>
      <span className={cn("block break-words", className)}>{localized.message}</span>
      <ApiErrorDetails details={localized.details} />
    </>
  );
}
