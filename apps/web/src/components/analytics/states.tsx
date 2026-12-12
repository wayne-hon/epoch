"use client";

import { Button, buttonVariants, Card, CardContent, cn, Skeleton } from "@epoch/ui";
import { AlertTriangle, LineChart, LogIn, RefreshCw } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";

/**
 * Three-state blocks for the analytics page (`/analytics`).
 *
 * Both reports share the API's `{ status, data?, note?, warnings[] }` envelope,
 * so "unavailable" renders as an explanatory block inside the card — never as an
 * error and never as a fabricated zero — while a transport failure keeps the
 * retry affordance. The two cards fail independently, so a broken attribution
 * read does not hide the Alpha-decay monitor.
 */

export function AnalyticsPageSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <Card className="p-5">
        <Skeleton className="h-28 w-full rounded-lg" />
      </Card>
      <Card className="p-5">
        <Skeleton className="h-64 w-full rounded-lg" />
      </Card>
    </div>
  );
}

export function AnalyticsBlockSkeleton({ height = "h-48" }: { height?: string }) {
  return (
    <div className="p-4" aria-busy="true">
      <Skeleton className={cn("w-full rounded-lg", height)} />
    </div>
  );
}

/**
 * "The evidence is not there" — the API's `status: "unavailable"`.
 *
 * The note is the API's own sentence explaining what is missing (fewer than 20
 * NAV observations, no snapshot, an unknown benchmark, …). It is displayed
 * verbatim: replacing it with a generic UI sentence would lose the reason.
 */
export function AnalyticsUnavailable({
  title,
  note,
  warnings = [],
}: {
  title: string;
  note?: string;
  warnings?: readonly string[];
}) {
  const { t } = useI18n();
  return (
    <div className="px-4 py-6">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border border-border/80 bg-panel/40">
          <LineChart className="size-3 text-faint" aria-hidden />
        </span>
        <div className="min-w-0">
          <h3 className="text-xs font-medium text-foreground">{title}</h3>
          <p className="mt-1 break-words text-[11px] leading-relaxed text-muted">
            {note && note.trim().length > 0 ? (
              <>
                <span className="text-faint">{t("errors.SERVER_NOTE")}: </span>
                {note}
              </>
            ) : (
              t("analytics.unavailable.title")
            )}
          </p>
          {warnings.length > 0 ? (
            <ul className="mt-2 space-y-0.5">
              {warnings.map((warning) => (
                <li key={warning} className="break-words text-[10px] leading-relaxed text-faint">
                  · {warning}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Read failure of one card: classified copy plus a retry for that card only. */
export function AnalyticsError({
  title,
  detail,
  error,
  onRetry,
}: {
  title: string;
  detail?: string | null;
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const localized = localizeApiError(error, t);
  return (
    <div className="px-4 py-6">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border border-down/30 bg-down/10">
          <AlertTriangle className="size-3 text-down" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-xs font-medium text-foreground">{title}</h3>
          {detail ? <p className="mt-1 text-[11px] leading-relaxed text-muted">{detail}</p> : null}
          <p className="mt-1 break-words text-[10px] leading-relaxed text-faint">
            {localized.message}
          </p>
          <ApiErrorDetails details={localized.details} className="text-left" />
          <Button variant="outline" size="sm" className="mt-3" onClick={onRetry}>
            <RefreshCw className="size-3" /> {t("common.retry")}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Full-page sign-in prompt for the privileged reads (401). */
export function AnalyticsSignInCard({
  title,
  body,
  actionLabel,
}: {
  title: string;
  body: string;
  actionLabel: string;
}) {
  return (
    <Card className="min-w-0 p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-accent/30 bg-accent/10">
        <LogIn className="size-4 text-accent" />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-[11px] leading-relaxed text-muted">{body}</p>
      <Link href="/login" className={cn(buttonVariants({ size: "sm" }), "mt-5")}>
        {actionLabel}
      </Link>
    </Card>
  );
}

/** Full-page empty state before an account id is committed. */
export function AnalyticsEmptyCard({ title, body }: { title: string; body: string }) {
  return (
    <Card className="min-w-0 p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-border/80 bg-panel/40">
        <LineChart className="size-4 text-faint" />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-[11px] leading-relaxed text-muted">{body}</p>
    </Card>
  );
}

export function AnalyticsPanel({
  title,
  subtitle,
  aside,
  children,
}: {
  title: string;
  subtitle?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-sm font-medium tracking-tight text-foreground">{title}</h2>
          {subtitle ? (
            <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">{subtitle}</p>
          ) : null}
        </div>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <CardContent className="min-w-0">{children}</CardContent>
    </Card>
  );
}
