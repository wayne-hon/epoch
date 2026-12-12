"use client";

import { Badge, cn } from "@epoch/ui";
import type { ReactNode } from "react";
import { Sparkline } from "@/components/charts/sparkline";
import { useI18n } from "@/lib/i18n";
import { changeToneClass, type SignalDirection, type SignalLevel } from "@/lib/workbench";

const LEVEL_VARIANT: Record<SignalLevel, "accent" | "neutral" | "outline"> = {
  hot: "accent",
  warm: "neutral",
  cold: "outline",
};

const LEVEL_DOT: Record<SignalLevel, string> = {
  hot: "bg-accent",
  warm: "bg-warning",
  cold: "bg-faint",
};

export function LevelBadge({ level }: { level: SignalLevel }) {
  const { t } = useI18n();
  return (
    <Badge variant={LEVEL_VARIANT[level]} className="gap-1 py-0 text-[10px] leading-4">
      <span className={cn("size-1 rounded-full", LEVEL_DOT[level])} aria-hidden />
      {t(`workbench.level.${level}`)}
    </Badge>
  );
}

/**
 * Numbers use the `num` class (tabular-nums) and the A-share tone helper, which
 * is the only place that knows red means up.
 */
export function ChangeValue({
  direction,
  children,
  className,
}: {
  direction: SignalDirection;
  children: ReactNode;
  className?: string;
}) {
  return <span className={cn("num", changeToneClass(direction), className)}>{children}</span>;
}

/**
 * Sparkline colours are decided by its `positive` prop. The A-share convention
 * wants red for up, so an up move passes `positive={false}` (the token that is
 * green) — see `changeToneClass` for the same swap on text.
 */
export function TrendSparkline({
  values,
  direction,
  className,
  ariaLabel,
}: {
  values: number[];
  direction: SignalDirection;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <Sparkline
      values={values}
      positive={direction !== "up"}
      className={className}
      ariaLabel={ariaLabel}
    />
  );
}

export function StrengthMeter({
  strength,
  level,
  compact = false,
}: {
  strength: number;
  level: SignalLevel;
  compact?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="sr-only">{t("workbench.strengthAria", { value: strength })}</span>
      <span
        aria-hidden
        className={cn("num text-foreground", compact ? "text-[12px]" : "text-[13px]")}
      >
        {strength}
      </span>
      <span className="h-1 w-9 overflow-hidden rounded-full bg-panel" aria-hidden>
        <span
          className={cn(
            "block h-full rounded-full",
            level === "hot" ? "bg-accent" : level === "warm" ? "bg-warning" : "bg-faint",
          )}
          style={{ width: `${strength}%` }}
        />
      </span>
    </div>
  );
}
