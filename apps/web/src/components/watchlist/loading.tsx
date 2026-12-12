"use client";

import { cn, Skeleton } from "@epoch/ui";
import { type ReactNode, useEffect, useState } from "react";

/**
 * Shared loading choreography for the watchlist and the home desk.
 *
 * Two small pieces, one rule each:
 *
 * - `FadeIn` fades a block in once it has mounted with data, so a query that
 *   resolves after the first paint does not pop into place. The `data-ready`
 *   attribute is the observable state the e2e suite and future styles can hook
 *   into without depending on animation timing.
 * - `ChartSkeleton` / `TableSkeleton` / `WatchlistPageSkeleton` are the single
 *   skeleton implementation for every lazy panel, so the page has one loading
 *   language instead of one per module.
 */
export function FadeIn({
  children,
  className,
  delayMs = 0,
}: {
  children: ReactNode;
  className?: string;
  delayMs?: number;
}) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs]);

  return (
    <div
      data-ready={ready}
      className={cn(
        "min-h-0 transition-opacity duration-300 ease-out",
        ready ? "opacity-100" : "opacity-0",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Placeholder for one chart panel while its candles load. */
export function ChartSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn("flex h-full min-h-0 flex-col gap-2 p-2", className)} aria-busy="true">
      <div className="flex items-center gap-2">
        <Skeleton className="h-2.5 w-24" />
        <Skeleton className="h-2.5 w-12" />
        <Skeleton className="ml-auto h-4 w-16" />
      </div>
      <Skeleton className="min-h-0 flex-1 rounded" />
    </div>
  );
}

/** Placeholder rows for the grouped table while the watchlists load. */
export function TableSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="flex min-h-0 flex-col gap-1 p-2" aria-busy="true">
      <Skeleton className="h-6 w-full rounded" />
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-5 w-full rounded" />
      ))}
    </div>
  );
}

/** Full-page skeleton used by the route-level `loading.tsx` boundary. */
export function WatchlistPageSkeleton() {
  return (
    <div className="flex min-h-0 w-full flex-col gap-1.5 p-1.5" aria-busy="true">
      <div className="flex shrink-0 items-center gap-2">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-5 w-48" />
        <Skeleton className="ml-auto h-6 w-40 rounded-lg" />
      </div>
      <div className="flex min-h-0 flex-col gap-1.5 lg:flex-row">
        <div className="flex min-h-0 flex-1 flex-col gap-1.5">
          <TableSkeleton rows={8} />
        </div>
        <Skeleton className="hidden min-h-[320px] rounded-lg lg:block lg:w-[46%]" />
      </div>
    </div>
  );
}
