"use client";

import { cn } from "@epoch/ui";
import type { ReactNode } from "react";

/**
 * Compact panel frame for the symbol page.
 *
 * The page is a trading terminal, not a marketing page: every panel shares the
 * same tight chrome (10px title, 3px vertical padding, 1px border) so ten stacked
 * blocks still fit the screen. `bodyClassName` lets a panel opt out of the inner
 * padding (charts and tables usually want none).
 */
export function SymbolPanel({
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
        "flex min-w-0 flex-col overflow-hidden rounded-md border border-border/70 bg-surface/40",
        className,
      )}
      aria-label={title}
    >
      <header className="flex shrink-0 items-center gap-x-1.5 border-b border-border/50 px-1.5 py-[3px]">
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
      <div className={cn("min-h-0 min-w-0 flex-1", bodyClassName ?? "px-1.5 py-1")}>{children}</div>
    </section>
  );
}

/** Tiny neutral chip used for sources, counts and states. */
export function PanelChip({
  children,
  tone = "neutral",
  title,
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "warning";
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex shrink-0 items-center rounded-sm border px-1 py-px text-[9px] leading-3",
        tone === "accent" && "border-accent/40 text-accent",
        tone === "warning" && "border-warning/40 text-warning",
        tone === "neutral" && "border-border/70 text-faint",
      )}
    >
      {children}
    </span>
  );
}
