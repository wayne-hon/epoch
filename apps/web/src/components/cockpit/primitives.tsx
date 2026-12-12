"use client";

import { formatPercent } from "@epoch/core";
import { Badge, cn } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import { changeToneClass } from "@/lib/workbench";
import { boardDirection } from "./helpers";

/**
 * Cockpit primitives.
 *
 * Colours are never written here: the tone helper decides red-up/green-down and
 * the badge variants come from the shared UI package, so a light theme or a
 * different market colour setting is a token change, not a page rewrite.
 */
export function StreakBadge({ consecutive }: { consecutive: number }) {
  const { t } = useI18n();
  if (!Number.isFinite(consecutive) || consecutive <= 0) {
    return <span className="num text-[11px] text-faint">—</span>;
  }
  return (
    <Badge
      variant={consecutive >= 3 ? "accent" : "neutral"}
      className="gap-1 py-0 text-[10px] leading-4"
    >
      {t("cockpit.consecutive", { count: consecutive })}
    </Badge>
  );
}

export function ChangeValue({ changePct, className }: { changePct: number; className?: string }) {
  return (
    <span className={cn("num", changeToneClass(boardDirection(changePct)), className)}>
      {formatPercent(changePct)}
    </span>
  );
}

/** Board-state dot: sealed uses the A-share "up" (red) token, broken stays faint. */
export function ToneDot({ tone }: { tone: "sealed" | "near" | "broken" }) {
  const dot = tone === "sealed" ? "bg-down" : tone === "near" ? "bg-warning" : "bg-faint";
  return <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot)} />;
}
