"use client";

import { useI18n } from "@/lib/i18n";
import type { RiskLimits } from "@/lib/queries";
import { CIRCUIT_BREAKER_THRESHOLDS } from "./circuit-breakers";
import { absCapText, ratioPercentText, toleranceText } from "./format";
import { RiskPanel } from "./states";

interface LimitRow {
  label: string;
  value: string;
  unit: string;
}

/**
 * The limits in force: the hard limits echoed by `GET /api/v1/risk` plus the
 * circuit-breaker thresholds the engine applies to every check.
 *
 * The hard limits are rendered from the API response, so a deployment with a
 * different config cannot be misreported. The breaker thresholds are not part
 * of that response: they are copied in `circuit-breakers.ts` from
 * `@epoch/quant`'s default rules (a unit test pins them to the engine), which is
 * the same rule set `POST /risk/check` applies when it returns its `actions`.
 * Nothing here is writable — overrides belong in versioned config, not the UI.
 */
export function LimitsCard({ limits }: { limits: RiskLimits }) {
  const { t } = useI18n();

  const limitRows: LimitRow[] = [
    {
      label: t("risk.limits.singleName"),
      value: ratioPercentText(limits.maxSingleNameWeight),
      unit: t("risk.limits.unitWeight"),
    },
    {
      label: t("risk.limits.sector"),
      value: ratioPercentText(limits.maxSectorWeight),
      unit: t("risk.limits.unitWeight"),
    },
    {
      label: t("risk.limits.netExposure"),
      value: absCapText(limits.maxNetExposure),
      unit: t("risk.limits.unitWeight"),
    },
    {
      label: t("risk.limits.tolerance"),
      value: toleranceText(limits.tolerance),
      unit: t("risk.limits.unitTolerance"),
    },
  ];

  const breakerRows: LimitRow[] = [
    {
      label: t("risk.limits.break.stopNew"),
      value: ratioPercentText(CIRCUIT_BREAKER_THRESHOLDS.stopNewDailyLossPct),
      unit: t("risk.limits.unitDailyLoss"),
    },
    {
      label: t("risk.limits.break.halt"),
      value: ratioPercentText(CIRCUIT_BREAKER_THRESHOLDS.haltDailyLossPct),
      unit: t("risk.limits.unitDailyLoss"),
    },
    {
      label: t("risk.limits.break.halve"),
      value: ratioPercentText(CIRCUIT_BREAKER_THRESHOLDS.halveDrawdownPct),
      unit: t("risk.limits.unitDrawdown"),
    },
    {
      label: t("risk.limits.break.liquidate"),
      value: ratioPercentText(CIRCUIT_BREAKER_THRESHOLDS.liquidateDrawdownPct),
      unit: t("risk.limits.unitDrawdown"),
    },
  ];

  return (
    <RiskPanel title={t("risk.limits.title")} subtitle={t("risk.limits.subtitle")}>
      <div className="min-w-0 space-y-3">
        <LimitTable rows={limitRows} />
        <div>
          <h3 className="text-[9px] uppercase tracking-[0.12em] text-faint">
            {t("risk.limits.break.title")}
          </h3>
          <LimitTable rows={breakerRows} />
        </div>
        <p className="border-t border-border/50 pt-2 text-[10px] leading-relaxed text-faint">
          {t("risk.limits.note")}
        </p>
      </div>
    </RiskPanel>
  );
}

function LimitTable({ rows }: { rows: LimitRow[] }) {
  const { t } = useI18n();
  return (
    <table className="w-full border-collapse text-left text-[11px]">
      <thead>
        <tr className="text-[9px] uppercase tracking-[0.12em] text-faint">
          <th scope="col" className="py-1.5 pr-3 font-medium">
            {t("risk.limits.col.limit")}
          </th>
          <th scope="col" className="py-1.5 text-right font-medium">
            {t("risk.limits.col.value")}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label} className="border-t border-border/40">
            <td className="py-1.5 pr-3 align-top text-muted">
              <span className="break-words">{row.label}</span>
            </td>
            <td className="num py-1.5 text-right align-top text-foreground">
              {row.value}
              <span className="ml-1 text-[9px] text-faint">{row.unit}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
