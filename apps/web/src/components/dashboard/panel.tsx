"use client";

import { cn } from "@epoch/ui";
import type { ReactNode } from "react";

/**
 * Shared frame for the desk blocks.
 *
 * The three columns stack a handful of panels each; every one needs the same
 * compact header (title, hint, freshness badge, action) and a body that fills
 * the rest of the panel. The header is deliberately tight — 10px copy, 4px of
 * vertical padding — because the desk is budgeted to exactly one viewport: a
 * few pixels of header padding repeated across ten panels is what pushes the
 * page into a scrollbar.
 *
 * The body is the fixed-height part: `min-h-0` lets a flex/grid child shrink
 * below its content, `overflow-hidden` makes sure a long cell truncates instead
 * of growing the column.
 */
export function DeskPanel({
  title,
  hint,
  badge,
  action,
  className,
  bodyClassName,
  children,
}: {
  title: string;
  hint?: string;
  badge?: ReactNode;
  action?: ReactNode;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        "flex min-w-0 shrink-0 flex-col overflow-hidden rounded-lg border border-border/80 bg-surface/40",
        className,
      )}
      aria-label={title}
    >
      <header className="flex shrink-0 items-center gap-x-1.5 border-b border-border/60 px-2 py-[3px]">
        <h2 className="shrink-0 text-[10px] font-medium leading-4 tracking-wide text-foreground">
          {title}
        </h2>
        {hint ? (
          <span className="min-w-0 truncate text-[9px] leading-4 text-faint">{hint}</span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {badge}
          {action}
        </div>
      </header>
      <div className={cn("min-h-0 flex-1 overflow-hidden", bodyClassName)}>{children}</div>
    </section>
  );
}
