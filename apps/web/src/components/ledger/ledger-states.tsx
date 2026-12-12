"use client";

import { Badge, Button, buttonVariants, cn, Skeleton } from "@epoch/ui";
import { AlertTriangle, Inbox, LogIn, RefreshCw } from "lucide-react";
import Link from "next/link";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";

/**
 * Shared three-state blocks for the ledger tabs.
 *
 * Every tab owns its own loading / empty / error rendering (a failing audit
 * read must not blank the registry table), so these are presentation-only.
 */

export function LedgerSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="space-y-2 p-5" aria-busy="true">
      {Array.from({ length: rows }).map((_, index) => (
        <Skeleton key={index} className="h-8 w-full rounded-md" />
      ))}
    </div>
  );
}

export function LedgerEmpty({ title, body }: { title: string; body: string }) {
  return (
    <div className="px-5 py-12 text-center">
      <div className="mx-auto grid size-9 place-items-center rounded-full border border-border/80 bg-panel/40">
        <Inbox className="size-4 text-faint" />
      </div>
      <h3 className="mt-3 text-xs font-medium text-foreground">{title}</h3>
      <p className="mx-auto mt-1 max-w-md text-[10px] leading-relaxed text-muted">{body}</p>
    </div>
  );
}

export function LedgerError({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const localized = localizeApiError(error, t);
  return (
    <div className="px-5 py-8">
      <div className="mx-auto max-w-md text-center">
        <div className="mx-auto grid size-9 place-items-center rounded-full border border-down/30 bg-down/10">
          <AlertTriangle className="size-4 text-down" />
        </div>
        <h3 className="mt-3 text-xs font-medium text-down">{title}</h3>
        <p className="mt-1 break-words text-[10px] leading-relaxed text-faint">
          {localized.message}
        </p>
        <ApiErrorDetails details={localized.details} className="text-left" />
        <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>
          <RefreshCw className="size-3.5" /> {t("common.retry")}
        </Button>
      </div>
    </div>
  );
}

/** Sign-in card used inside a privileged tab (audit) when the API says 401. */
export function LedgerSignInCard({ title, body }: { title: string; body: string }) {
  const { t } = useI18n();
  return (
    <div className="px-5 py-12 text-center">
      <div className="mx-auto grid size-9 place-items-center rounded-full border border-accent/30 bg-accent/10">
        <LogIn className="size-4 text-accent" />
      </div>
      <h3 className="mt-3 text-xs font-medium text-foreground">{title}</h3>
      <p className="mx-auto mt-1 max-w-md text-[10px] leading-relaxed text-muted">{body}</p>
      <Link href="/login" className={cn(buttonVariants({ size: "sm" }), "mt-4")}>
        {t("ledger.signIn.action")}
      </Link>
    </div>
  );
}

/**
 * Offset pager. The list contracts only return `entries`, so "next" is enabled
 * while the current page is full and the API answers a short page at the end.
 */
export function LedgerPager({
  page,
  limit,
  count,
  hasNext,
  onPrev,
  onNext,
  disabled,
}: {
  page: number;
  limit: number;
  count: number;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-2.5">
      <span className="text-[10px] text-faint">
        {t("ledger.pagination.hint", { limit })} · {t("ledger.count", { count })}
      </span>
      <div className="flex items-center gap-1.5">
        <Button variant="outline" size="sm" disabled={disabled || page === 0} onClick={onPrev}>
          {t("ledger.pagination.prev")}
        </Button>
        <Badge variant="outline" className="num">
          {t("ledger.pagination.page", { page: page + 1 })}
        </Badge>
        <Button variant="outline" size="sm" disabled={disabled || !hasNext} onClick={onNext}>
          {t("ledger.pagination.next")}
        </Button>
      </div>
    </div>
  );
}
