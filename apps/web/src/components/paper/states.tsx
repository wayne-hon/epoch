"use client";

import { Button, buttonVariants, Card, CardContent, cn, Skeleton } from "@epoch/ui";
import { AlertTriangle, Check, Inbox, LogIn, RefreshCw, X } from "lucide-react";
import Link from "next/link";
import type { ComponentType, ReactNode } from "react";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { localizeApiError } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";

/**
 * Three-state (loading / empty / error) blocks for the paper evidence page.
 *
 * Every panel owns its own states, so a failure in one block never blanks the
 * whole page; these are presentation-only and take all copy as props.
 */

export function PaperStatsSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-busy="true">
      {Array.from({ length: 6 }).map((_, index) => (
        <Skeleton key={index} className="h-[4.5rem] rounded-xl" />
      ))}
    </div>
  );
}

export function PaperBlockSkeleton({ height = "h-48" }: { height?: string }) {
  return (
    <Card className="p-5" aria-busy="true">
      <Skeleton className={cn("w-full rounded-lg", height)} />
    </Card>
  );
}

export function PaperEmpty({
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

export function PaperError({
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
    <Card className="p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-down/30 bg-down/10">
        <AlertTriangle className="size-4 text-down" />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">{title}</h2>
      <p className="mt-1.5 break-words text-xs leading-relaxed text-muted">{localized.message}</p>
      <ApiErrorDetails details={localized.details} className="text-left" />
      <Button variant="outline" size="sm" className="mt-5" onClick={onRetry}>
        <RefreshCw className="size-3.5" /> {t("common.retry")}
      </Button>
    </Card>
  );
}

/** Sign-in prompt used where a write surface would be (and for the empty page). */
export function PaperSignInCard({
  title,
  body,
  action = true,
}: {
  title: string;
  body: string;
  action?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Card className="p-8 text-center">
      <div className="mx-auto grid size-10 place-items-center rounded-full border border-accent/30 bg-accent/10">
        <LogIn className="size-4 text-accent" />
      </div>
      <h2 className="mt-4 text-sm font-medium text-foreground">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-[11px] leading-relaxed text-muted">{body}</p>
      {action ? (
        <Link href="/login" className={cn(buttonVariants({ size: "sm" }), "mt-5")}>
          {t("paper.signIn.action")}
        </Link>
      ) : null}
    </Card>
  );
}

/** Dismissible inline notice for a successful mutation or a form-level warning. */
export function PaperNotice({
  tone = "success",
  children,
  onDismiss,
}: {
  tone?: "success" | "warning" | "error";
  children: ReactNode;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const Icon = tone === "success" ? Check : AlertTriangle;
  const palette =
    tone === "success"
      ? "border-accent/30 bg-accent/10 text-accent"
      : tone === "error"
        ? "border-down/30 bg-down/10 text-down"
        : "border-warning/30 bg-warning/10 text-warning";
  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2 text-[11px] leading-relaxed",
        palette,
      )}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 break-words">{children}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("common.close")}
        className="shrink-0 opacity-80 transition-opacity hover:opacity-100"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/** Compact inline hint (no card) for the read-only / sign-in banner. */
export function PaperInlineNotice({
  children,
  action = true,
}: {
  children: ReactNode;
  action?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2">
      <LogIn className="size-3.5 shrink-0 text-accent" aria-hidden />
      <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-muted">{children}</p>
      {action ? (
        <Link
          href="/login"
          className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0")}
        >
          {t("paper.signIn.action")}
        </Link>
      ) : null}
    </div>
  );
}

export function PaperPanel({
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
