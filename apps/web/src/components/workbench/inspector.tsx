"use client";

import { formatCompact, formatPercent, formatPrice, formatSigned, formatVolume } from "@epoch/core";
import { Badge, buttonVariants, cn, Skeleton } from "@epoch/ui";
import { ArrowUpRight, Bot, Crosshair, FlaskConical, PanelRightClose, X } from "lucide-react";
import Link from "next/link";
import { Stat } from "@/components/ui/stat";
import { formatRatio } from "@/lib/format";
import { assetClassLabelKey, marketLabelKey, useI18n } from "@/lib/i18n";
import type { WorkbenchRow } from "@/lib/workbench";
import { ChangeValue, LevelBadge, StrengthMeter, TrendSparkline } from "./primitives";

export function Inspector({
  row,
  mode = "panel",
  onCollapse,
  onClose,
}: {
  row: WorkbenchRow | null;
  mode?: "panel" | "sheet";
  onCollapse?: () => void;
  onClose?: () => void;
}) {
  const { t } = useI18n();

  return (
    <div
      className={cn(
        "flex min-h-0 flex-col overflow-hidden",
        mode === "panel"
          ? "rounded-xl border border-border/80 bg-surface/60"
          : "bg-background pb-[calc(0.5rem+env(safe-area-inset-bottom))]",
      )}
    >
      <header className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="eyebrow">{t("workbench.inspector.title")}</span>
          {row ? (
            <span className="num truncate text-xs font-medium text-foreground">
              {row.instrument.symbol}
            </span>
          ) : null}
        </div>
        {mode === "panel" ? (
          <button
            type="button"
            onClick={onCollapse}
            aria-label={t("workbench.inspector.collapse")}
            title={t("workbench.inspector.collapse")}
            className="grid size-6 place-items-center rounded text-faint transition-colors hover:bg-panel/60 hover:text-foreground"
          >
            <PanelRightClose className="size-3.5" />
          </button>
        ) : (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("workbench.inspector.close")}
            title={t("workbench.inspector.close")}
            className="grid size-7 place-items-center rounded text-muted transition-colors hover:bg-panel/60 hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        )}
      </header>

      {row ? <InspectorBody row={row} mode={mode} /> : <InspectorEmpty />}
    </div>
  );
}

function InspectorBody({ row, mode }: { row: WorkbenchRow; mode: "panel" | "sheet" }) {
  const { t, formatDate } = useI18n();
  const { instrument } = row;
  const quote = instrument.quote;
  const symbol = encodeURIComponent(instrument.symbol);

  const momentum = t("workbench.evidence.momentum", { value: formatPercent(row.momentum) });
  const activity = t("workbench.evidence.activity", {
    multiple: row.turnoverMultiple.toFixed(1),
  });
  const amplitude = t("workbench.evidence.amplitude", { value: formatPercent(row.amplitude) });
  const limits = [
    t("workbench.limit.proxy"),
    t("workbench.limit.sample"),
    ...(row.turnoverMultiple < 0.5 ? [t("workbench.limit.liquidity")] : []),
  ];

  return (
    <div
      className={cn(
        "min-h-0 flex-1 space-y-3 overflow-y-auto p-3",
        mode === "panel" ? "max-h-[calc(100dvh-8rem)]" : "max-h-[70dvh]",
      )}
    >
      <div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium text-foreground">
              {instrument.name}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <Badge variant="outline">{instrument.exchange}</Badge>
              <Badge variant="neutral">{t(marketLabelKey(instrument.market))}</Badge>
              <Badge variant="neutral">{t(assetClassLabelKey(instrument.assetClass))}</Badge>
            </div>
          </div>
          <LevelBadge level={row.level} />
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <span className="num text-xl font-medium tracking-tight text-foreground">
            {formatPrice(quote.price, instrument.currency)}
          </span>
          <ChangeValue direction={row.direction} className="text-[12px]">
            {formatPercent(quote.changePercent)}
            <span className="ml-1 text-[10px] text-muted">{formatSigned(quote.change)}</span>
          </ChangeValue>
        </div>
      </div>

      <div className="rounded-lg border border-border/60 bg-background/40 p-2.5">
        <div className="flex items-center justify-between gap-2 text-[10px] text-faint">
          <span>{t("workbench.inspector.sparkline")}</span>
          <span className="num">{momentum}</span>
        </div>
        <div className="mt-1.5 h-12">
          <TrendSparkline
            values={instrument.sparkline}
            direction={row.direction}
            ariaLabel={`${t("workbench.inspector.sparkline")} ${instrument.symbol}`}
          />
        </div>
        <div className="mt-1.5 text-[9px] text-faint">
          {t("workbench.inspector.updated", { time: formatDate(quote.updatedAt) })}
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border border-border/60">
        <div className="grid grid-cols-2 gap-px bg-border/50">
          <Stat
            className="bg-surface"
            label={t("workbench.inspector.dayHigh")}
            value={formatPrice(quote.dayHigh, instrument.currency)}
          />
          <Stat
            className="bg-surface"
            label={t("workbench.inspector.dayLow")}
            value={formatPrice(quote.dayLow, instrument.currency)}
          />
          <Stat
            className="bg-surface"
            label={t("workbench.inspector.turnover")}
            value={formatCompact(row.turnover, instrument.currency)}
          />
          <Stat
            className="bg-surface"
            label={t("workbench.inspector.volume")}
            value={formatVolume(quote.volume)}
          />
          <Stat
            className="bg-surface"
            label={t("workbench.inspector.range")}
            value={formatRatio(row.rangePosition, 0)}
          />
          <Stat
            className="bg-surface"
            label={t("workbench.inspector.momentum")}
            value={formatPercent(row.momentum)}
          />
        </div>
      </div>

      <div>
        <div className="flex items-center justify-between gap-2">
          <span className="eyebrow">{t("workbench.inspector.evidence")}</span>
          <StrengthMeter strength={row.strength} level={row.level} />
        </div>
        <ul className="mt-1 space-y-0.5 text-[11px] text-muted">
          <li>· {momentum}</li>
          <li>· {activity}</li>
          <li>· {amplitude}</li>
        </ul>
        <div className="eyebrow mt-2">{t("workbench.inspector.limitations")}</div>
        <div className="mt-1 flex flex-wrap gap-1">
          {limits.map((limit) => (
            <span
              key={limit}
              className="rounded border border-border/60 px-1.5 py-0.5 text-[9px] text-faint"
            >
              {limit}
            </span>
          ))}
        </div>
      </div>

      <div className="grid gap-2">
        <Link
          href={`/validation?symbol=${symbol}`}
          className={cn(buttonVariants({ variant: "accent", size: "sm" }), "w-full justify-center")}
        >
          <FlaskConical className="size-3.5" />
          {t("workbench.inspector.validate")}
        </Link>
        <div className="grid grid-cols-2 gap-2">
          <Link
            href="/agent"
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), "justify-center")}
          >
            <Bot className="size-3.5" />
            {t("workbench.inspector.askAgent")}
          </Link>
          <Link
            href={`/symbols/${symbol}`}
            className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "justify-center")}
          >
            {t("workbench.inspector.open")}
            <ArrowUpRight className="size-3.5" />
          </Link>
        </div>
      </div>

      <p className="border-t border-border/50 pt-2 text-[9px] leading-relaxed text-faint">
        {t("workbench.inspector.proxyNote")}
      </p>
    </div>
  );
}

function InspectorEmpty() {
  const { t } = useI18n();
  return (
    <div className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      <Crosshair className="size-6 text-faint" />
      <p className="text-xs font-medium text-muted">{t("workbench.inspector.emptyTitle")}</p>
      <p className="text-[11px] leading-relaxed text-faint">{t("workbench.inspector.emptyBody")}</p>
    </div>
  );
}

export function InspectorSkeleton() {
  return (
    <div className="space-y-3 rounded-xl border border-border/80 bg-surface/60 p-3">
      <Skeleton className="h-3 w-16" />
      <Skeleton className="h-5 w-40" />
      <div className="flex gap-1">
        <Skeleton className="h-4 w-14 rounded-full" />
        <Skeleton className="h-4 w-14 rounded-full" />
      </div>
      <Skeleton className="h-20 w-full" />
      <div className="grid grid-cols-2 gap-2">
        {Array.from({ length: 6 }).map((_, index) => (
          <Skeleton key={index} className="h-12 w-full" />
        ))}
      </div>
      <Skeleton className="h-8 w-full" />
    </div>
  );
}
