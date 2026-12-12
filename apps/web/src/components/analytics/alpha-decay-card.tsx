"use client";

import { Badge, cn } from "@epoch/ui";
import type { UseQueryResult } from "@tanstack/react-query";
import { AlertTriangle, Info } from "lucide-react";
import { Sparkline } from "@/components/charts/sparkline";
import { ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { AlphaDecayResponseBody } from "@/lib/queries";
import {
  analyticsErrorKey,
  decayActionKey,
  decayActionTone,
  decayStatusKey,
  decayTone,
  numberOrDash,
  percentOrDash,
  pnlToneClass,
} from "./format";
import {
  AnalyticsBlockSkeleton,
  AnalyticsError,
  AnalyticsPanel,
  AnalyticsUnavailable,
} from "./states";

/**
 * Alpha-decay card.
 *
 * The monitor compares the current rolling annualised Sharpe with the trailing
 * window's peak and returns one of `ok` / `decay` / `halt` plus a suggested
 * action. Two honesty rules drive the rendering:
 *
 * - A short sample is `ok` but `sufficient: false` — "not enough observations"
 *   is never evidence of health, so the card says so explicitly.
 * - An `unavailable` envelope is rendered with the API's own note (usually
 *   "fewer than 20 NAV observations") instead of showing a zero Sharpe.
 */
export function AlphaDecayCard({
  query,
}: {
  query: UseQueryResult<AlphaDecayResponseBody, Error>;
}) {
  const { t } = useI18n();
  const data = query.data;
  const errorStatus = query.error instanceof ApiClientError ? query.error.status : null;

  const aside = data?.data ? (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={decayTone(data.data.decayStatus)} className="shrink-0">
        {t(decayStatusKey(data.data.decayStatus))}
      </Badge>
      <Badge variant={decayActionTone(data.data.action)} className="shrink-0">
        {t("analytics.alpha.action")}: {t(decayActionKey(data.data.action))}
      </Badge>
    </div>
  ) : null;

  return (
    <AnalyticsPanel
      title={t("analytics.alpha.title")}
      subtitle={t("analytics.alpha.subtitle")}
      aside={aside}
    >
      {query.isPending ? (
        <AnalyticsBlockSkeleton height="h-48" />
      ) : query.isError && query.error ? (
        <AnalyticsError
          title={t("analytics.alpha.error.title")}
          detail={t(analyticsErrorKey(errorStatus))}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : data?.status === "unavailable" ? (
        <AnalyticsUnavailable
          title={t("analytics.alpha.unavailable.title")}
          note={data.note}
          warnings={data.warnings}
        />
      ) : data?.data ? (
        <AlphaDecayReportView report={data.data} note={data.note} warnings={data.warnings} />
      ) : null}
    </AnalyticsPanel>
  );
}

/** The `ok` report body: Sharpe levels, ratio vs thresholds, series, reasons. */
function AlphaDecayReportView({
  report,
  note,
  warnings,
}: {
  report: NonNullable<AlphaDecayResponseBody["data"]>;
  note?: string;
  warnings: readonly string[];
}) {
  const { t } = useI18n();

  const levels = [
    {
      label: t("analytics.alpha.current"),
      value: numberOrDash(report.currentSharpe),
      tone: "text-foreground",
    },
    {
      label: t("analytics.alpha.reference"),
      value: numberOrDash(report.referenceSharpe),
      tone: "text-foreground",
    },
    {
      label: t("analytics.alpha.ratio"),
      value: numberOrDash(report.ratio),
      tone:
        report.ratio != null && report.ratio <= report.thresholds.haltRatio
          ? "text-down"
          : pnlToneClass(report.ratio),
    },
  ];

  const meta = [
    { label: t("analytics.alpha.asOf"), value: report.asOf },
    {
      label: t("analytics.alpha.window"),
      value: t("analytics.alpha.days", { days: report.window }),
    },
    {
      label: t("analytics.alpha.lookback"),
      value: t("analytics.alpha.days", { days: report.lookback }),
    },
    { label: t("analytics.alpha.annualization"), value: String(report.annualization) },
  ];

  // A rising rolling Sharpe is "positive" in the chart's tone sense; when the
  // current level is unknown the direction falls back to neutral-safe `true`.
  const rising =
    report.currentSharpe != null && report.referenceSharpe != null
      ? report.currentSharpe >= report.referenceSharpe
      : true;

  return (
    <div className="space-y-4">
      <dl className="grid gap-2 sm:grid-cols-3">
        {levels.map((item) => (
          <div
            key={item.label}
            className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
          >
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">{item.label}</dt>
            <dd className={cn("num mt-0.5 truncate text-[13px]", item.tone)}>{item.value}</dd>
          </div>
        ))}
      </dl>

      <p className="text-[10px] leading-relaxed text-faint">
        {t("analytics.alpha.thresholds", {
          decay: percentOrDash(report.thresholds.decayRatio),
          halt: percentOrDash(report.thresholds.haltRatio),
        })}
      </p>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("analytics.alpha.series")}
          </h3>
          <Badge variant={report.sufficient ? "outline" : "down"} className="shrink-0">
            {report.sufficient
              ? t("analytics.alpha.sufficient")
              : t("analytics.alpha.insufficient", { window: report.window })}
          </Badge>
        </div>
        <div className="mt-1.5 h-16 w-full">
          <Sparkline
            values={report.rollingSharpe}
            positive={rising}
            ariaLabel={t("analytics.alpha.series")}
          />
        </div>
        <p className="mt-1 text-[10px] leading-relaxed text-faint">
          {t("analytics.alpha.observations", {
            nav: report.navObservations,
            returns: report.returnObservations,
            rolling: report.rollingObservations,
          })}
        </p>
      </div>

      <dl className="grid gap-2 sm:grid-cols-4">
        {meta.map((item) => (
          <div
            key={item.label}
            className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
          >
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">{item.label}</dt>
            <dd className="num mt-0.5 break-words text-[11px] text-foreground">{item.value}</dd>
          </div>
        ))}
      </dl>

      <div>
        <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
          {t("analytics.alpha.reasons")}
        </h3>
        {report.reasons.length === 0 ? (
          <p className="mt-1 text-[10px] leading-relaxed text-faint">
            {t("analytics.alpha.reasons.none")}
          </p>
        ) : (
          <ul className="mt-1 space-y-0.5">
            {report.reasons.map((reason) => (
              <li
                key={reason}
                className="flex items-start gap-1.5 text-[10px] leading-relaxed text-warning"
              >
                <AlertTriangle className="mt-px size-3 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{reason}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {warnings.length > 0 ? (
        <div>
          <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("analytics.attribution.warnings")}
          </h3>
          <ul className="mt-1 space-y-0.5">
            {warnings.map((warning) => (
              <li key={warning} className="break-words text-[10px] leading-relaxed text-faint">
                · {warning}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {note && note.trim().length > 0 ? (
        <p className="flex items-start gap-1.5 border-t border-border/50 pt-2 text-[10px] leading-relaxed text-faint">
          <Info className="mt-px size-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">
            <span className="text-muted">{t("errors.SERVER_NOTE")}: </span>
            {note}
          </span>
        </p>
      ) : null}
    </div>
  );
}
