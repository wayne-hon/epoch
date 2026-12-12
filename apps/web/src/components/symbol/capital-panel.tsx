"use client";

import { useI18n } from "@/lib/i18n";
import { formatMetricValue } from "./metric-format";
import { type MetricDraft, metricByKey } from "./metrics-model";
import { PanelChip, SymbolPanel } from "./symbol-panel";
import { hasNumber, quoteToneClass } from "./tone";

const CAPITAL_KEYS = ["amount", "volume", "turnoverRate", "volumeRatio", "amplitude"] as const;

/**
 * Capital block (right column): turnover, volume, turnover rate, volume ratio and
 * amplitude, plus an explicit "money flow is not connected" note.
 *
 * The per-symbol main/block-order flow needs a trade-by-trade or order-split feed
 * that no connected vendor provides, so this panel states that instead of
 * painting an estimated flow. The last quote clock is shown so the numbers are
 * never mistaken for live ticks after the session.
 */
export function CapitalPanel({
  rows,
  currency,
  asOf,
}: {
  rows: MetricDraft[];
  currency: string;
  asOf?: string | null;
}) {
  const { t } = useI18n();

  return (
    <SymbolPanel
      title={t("sym.capital.title")}
      badge={asOf ? <PanelChip>{t("sym.capital.asOf", { time: asOf })}</PanelChip> : null}
      bodyClassName="px-1 py-0.5"
    >
      <dl>
        {CAPITAL_KEYS.map((key) => {
          const row = metricByKey(rows, key);
          if (!row) return null;
          const text = formatMetricValue(row, currency);
          return (
            <div
              key={key}
              className="flex h-[21px] items-center justify-between gap-1 border-b border-border/25 px-0.5"
            >
              <dt className="min-w-0 truncate text-[10px] text-faint">{t(row.labelKey)}</dt>
              <dd
                className={
                  text === null
                    ? "num text-[11px] text-faint"
                    : `num text-[11px] text-foreground ${
                        row.toneBySign && hasNumber(row.value) ? quoteToneClass(row.value) : ""
                      }`
                }
              >
                {text ?? t("sym.metrics.none")}
              </dd>
            </div>
          );
        })}
      </dl>

      <div className="mt-1 border-t border-border/40 pt-1">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] text-faint">{t("sym.capital.flowTitle")}</span>
          <span className="text-[10px] text-muted">{t("sym.capital.flowUnavailable")}</span>
        </div>
        <p className="mt-0.5 break-words text-[9px] leading-relaxed text-faint">
          {t("sym.capital.flowNote")}
        </p>
      </div>
    </SymbolPanel>
  );
}
