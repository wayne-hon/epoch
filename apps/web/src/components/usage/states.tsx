"use client";

import { Button, buttonVariants, Card, cn, Skeleton } from "@epoch/ui";
import { AlertTriangle, Inbox, Info, LogIn, RefreshCw } from "lucide-react";
import Link from "next/link";
import type { ComponentType, ReactNode } from "react";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";

/**
 * Shared blocks for the cost report (`/usage`).
 *
 * Every section owns its loading / empty / unavailable / error rendering, so a
 * missing API extension (byRole/events) or a failing read degrades one block
 * instead of blanking the whole page.
 */

export function UsageStatsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" aria-busy="true">
      {Array.from({ length: 3 }).map((_, index) => (
        <Skeleton key={index} className="h-[5.25rem] rounded-xl" />
      ))}
    </div>
  );
}

export function UsageBlockSkeleton({ height = "h-48" }: { height?: string }) {
  return (
    <Card className="p-5" aria-busy="true">
      <Skeleton className={cn("w-full rounded-lg", height)} />
    </Card>
  );
}

export function UsagePageSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <UsageStatsSkeleton />
      <UsageBlockSkeleton height="h-40" />
      <UsageBlockSkeleton height="h-56" />
      <UsageBlockSkeleton height="h-56" />
    </div>
  );
}

export function UsageEmpty({
  title,
  body,
  icon: Icon = Inbox,
  action,
}: {
  title: string;
  body: string;
  icon?: ComponentType<{ className?: string }>;
  action?: ReactNode;
}) {
  return (
    <div className="px-5 py-10 text-center">
      <div className="mx-auto grid size-9 place-items-center rounded-full border border-border/80 bg-panel/40">
        <Icon className="size-4 text-faint" />
      </div>
      <h3 className="mt-3 text-xs font-medium text-foreground">{title}</h3>
      <p className="mx-auto mt-1 max-w-md text-[10px] leading-relaxed text-muted">{body}</p>
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}

/**
 * "Not available in this API version" block. Deliberately not an error: the
 * parallel API extension may not be deployed yet, and the rest of the report
 * stays usable, so the page says 暂不可用 instead of showing a retry button.
 */
export function UsageUnavailable({ title, body }: { title: string; body: string }) {
  return (
    <div className="px-5 py-8">
      <div className="mx-auto max-w-md text-center">
        <div className="mx-auto grid size-9 place-items-center rounded-full border border-accent/30 bg-accent/10">
          <Info className="size-4 text-accent" aria-hidden />
        </div>
        <h3 className="mt-3 text-xs font-medium text-foreground">{title}</h3>
        <p className="mt-1 text-[10px] leading-relaxed text-muted">{body}</p>
      </div>
    </div>
  );
}

export function UsageError({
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
    <Card className="p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-down/30 bg-down/10">
        <AlertTriangle className="size-4 text-down" aria-hidden />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">{title}</h2>
      {detail ? (
        <p className="mx-auto mt-2 max-w-md text-[11px] leading-relaxed text-warning">{detail}</p>
      ) : null}
      <p className="mx-auto mt-1.5 max-w-md break-words text-[10px] leading-relaxed text-faint">
        {localized.message}
      </p>
      <ApiErrorDetails details={localized.details} className="text-left" />
      <Button variant="outline" size="sm" className="mt-5" onClick={onRetry}>
        <RefreshCw className="size-3.5" /> {t("common.retry")}
      </Button>
    </Card>
  );
}

/** Sign-in prompt: the usage endpoint is account-scoped, so 401 is a state. */
export function UsageSignInCard({ title, body }: { title: string; body: string }) {
  const { t } = useI18n();
  return (
    <Card className="p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-accent/30 bg-accent/10">
        <LogIn className="size-4 text-accent" aria-hidden />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-[11px] leading-relaxed text-muted">{body}</p>
      <Link href="/login" className={cn(buttonVariants({ size: "sm" }), "mt-5")}>
        {t("usage.signIn.action")}
      </Link>
    </Card>
  );
}

/** Card shell used by the three report sections. */
export function UsagePanel({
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
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3.5 sm:px-5 sm:py-4">
        <div className="min-w-0">
          <h2 className="text-sm font-medium tracking-tight text-foreground">{title}</h2>
          {subtitle ? (
            <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">{subtitle}</p>
          ) : null}
        </div>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <div className="min-w-0">{children}</div>
    </Card>
  );
}
