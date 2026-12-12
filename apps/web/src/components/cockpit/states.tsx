"use client";

import { Button, Card, Skeleton } from "@epoch/ui";
import { AlertTriangle, Inbox, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { useI18n } from "@/lib/i18n";

/**
 * Degraded states for the cockpit.
 *
 * The board snapshot is derived from stored daily bars, so "not deployed yet",
 * "no bars" and "no rows today" are normal answers. Each one gets its own,
 * explicit state — never a placeholder row with invented numbers.
 */
export function CockpitUnavailable({
  onRetry,
  title,
  message,
  note,
}: {
  onRetry: () => void;
  title?: string;
  /** Replaces the generic explanation when a view has a more specific one. */
  message?: string;
  /** Diagnostic from the API (`note`), shown as raw evidence, not as copy. */
  note?: string;
}) {
  const { t } = useI18n();
  return (
    <Card className="flex flex-col items-center gap-3 px-5 py-12 text-center">
      <div className="grid size-10 place-items-center rounded-full border border-warning/30 bg-warning/10">
        <AlertTriangle className="size-4 text-warning" />
      </div>
      <h2 className="text-sm font-medium text-foreground">
        {title ?? t("cockpit.unavailable.title")}
      </h2>
      <p className="max-w-md text-xs leading-relaxed text-muted">
        {message ?? t("cockpit.unavailable.body")}
      </p>
      {note ? (
        <p className="num max-w-md break-words rounded-md border border-border/60 bg-panel/40 px-2 py-1 text-[10px] text-faint">
          {note}
        </p>
      ) : null}
      <Button variant="outline" size="sm" className="mt-1" onClick={onRetry}>
        <RefreshCw className="size-3.5" /> {t("cockpit.unavailable.retry")}
      </Button>
    </Card>
  );
}

export function CockpitEmpty({ message, action }: { message: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-4 py-14 text-center">
      <Inbox className="size-5 text-faint" />
      <p className="text-xs text-muted">{message}</p>
      {action}
    </div>
  );
}

export function CockpitTableSkeleton() {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={t("cockpit.table.loading")}
      className="overflow-hidden rounded-xl border border-border/80 bg-surface/40"
    >
      <div className="flex items-center gap-3 border-b border-border/60 px-3 py-2">
        <Skeleton className="h-2.5 w-14" />
        <Skeleton className="h-2.5 w-24" />
        <Skeleton className="ml-auto h-2.5 w-12" />
      </div>
      {Array.from({ length: 10 }).map((_, index) => (
        <div
          key={index}
          className="flex h-9 items-center gap-3 border-t border-border/30 px-3 first:border-t-0"
        >
          <Skeleton className="h-3 w-24" />
          <Skeleton className="hidden h-3 w-20 sm:block" />
          <Skeleton className="ml-auto h-3 w-14" />
          <Skeleton className="h-3 w-12" />
          <Skeleton className="hidden h-3 w-10 md:block" />
        </div>
      ))}
    </div>
  );
}
