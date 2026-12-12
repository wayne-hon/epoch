"use client";

import { cn, Skeleton } from "@epoch/ui";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { formatMetricValue } from "./metric-format";
import type { MetricDraft, MetricSource } from "./metrics-model";
import { PanelChip, SymbolPanel } from "./symbol-panel";
import { hasNumber, quoteToneClass } from "./tone";

const SOURCE_LABEL_KEYS: Record<MetricSource, TranslationKey> = {
  vendor: "sym.src.vendor",
  quote: "sym.src.quote",
  candles: "sym.src.candles",
  derived: "sym.src.derived",
  estimated: "sym.src.estimated",
  none: "sym.src.none",
};

/** Fields inferred or estimated rather than reported: marked with a superscript. */
function isInferred(source: MetricSource): boolean {
  return source === "derived" || source === "estimated";
}

/**
 * Dense key-indicator panel (left column).
 *
 * Two columns of `22px` rows: an A-share terminal reads dozens of numbers without
 * scrolling, and every row keeps its source in the `title` plus a superscript
 * mark when the value is inferred. A `null` value renders 「暂无」 — there is no
 * zero-fill anywhere in this component.
 */
export function KeyMetrics({
  rows,
  currency,
  state,
  note,
}: {
  rows: MetricDraft[];
  currency: string;
  state: "loading" | "ok" | "unavailable";
  /** Server-side degradation note (e.g. the valuation feed is down). */
  note?: string;
}) {
  const { t } = useI18n();

  const format = (row: MetricDraft): string | null => formatMetricValue(row, currency);

  return (
    <SymbolPanel
      title={t("sym.metrics.title")}
      hint={t("sym.metrics.derivedNote")}
      badge={
        state === "loading" ? null : state === "ok" ? (
          <PanelChip tone="accent">{t("symbol.quote.live")}</PanelChip>
        ) : (
          <PanelChip tone="warning">{t("symbol.quote.unavailable")}</PanelChip>
        )
      }
      bodyClassName="px-1 py-0.5"
    >
      {state === "loading" ? (
        <div className="grid grid-cols-2 gap-x-2">
          {Array.from({ length: 16 }).map((_, index) => (
            <div key={index} className="flex h-[22px] items-center justify-between gap-1 px-0.5">
              <Skeleton className="h-2.5 w-12" />
              <Skeleton className="h-3 w-14" />
            </div>
          ))}
        </div>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-x-2">
            {rows.map((row) => {
              const text = format(row);
              const label = t(row.labelKey);
              const sourceLabel = t(SOURCE_LABEL_KEYS[row.source]);
              const hint = row.hintKey ? t(row.hintKey) : undefined;
              const title = [label, sourceLabel, hint].filter(Boolean).join(" · ");
              return (
                <div
                  key={row.key}
                  title={title}
                  className="flex h-[22px] items-center justify-between gap-1 border-b border-border/25 px-0.5"
                >
                  <dt className="min-w-0 truncate text-[10px] leading-3 text-faint">{label}</dt>
                  <dd className="num flex shrink-0 items-center gap-0.5 text-[11px] leading-3">
                    {text === null ? (
                      <span className="text-faint">{t("sym.metrics.none")}</span>
                    ) : (
                      <span
                        className={cn(
                          "text-foreground",
                          row.toneBySign && hasNumber(row.value)
                            ? quoteToneClass(row.value)
                            : undefined,
                        )}
                      >
                        {text}
                        {isInferred(row.source) ? (
                          <span className="ml-px align-super text-[8px] text-warning">*</span>
                        ) : null}
                      </span>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          <p className="mt-1 border-t border-border/40 px-0.5 pt-1 text-[9px] leading-relaxed text-faint">
            {state === "unavailable" && note ? note : t("sym.metrics.derivedNote")}
          </p>
        </>
      )}
    </SymbolPanel>
  );
}
