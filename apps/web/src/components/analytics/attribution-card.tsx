"use client";

import { Badge, cn } from "@epoch/ui";
import type { UseQueryResult } from "@tanstack/react-query";
import { AlertTriangle, Info } from "lucide-react";
import { ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { AttributionResponseBody } from "@/lib/queries";
import {
  analyticsErrorKey,
  attributionStatusKey,
  attributionStatusTone,
  effectBarClass,
  effectBarPct,
  effectsTotal,
  percentOrDash,
  pnlToneClass,
  residualKey,
  residualTone,
  signedPercent,
} from "./format";
import {
  AnalyticsBlockSkeleton,
  AnalyticsError,
  AnalyticsPanel,
  AnalyticsUnavailable,
} from "./states";

/**
 * Approximate Brinson attribution card.
 *
 * The card never fabricates a decomposition: when the API answers
 * `status: "unavailable"` the page shows the API's own `note` explaining what is
 * missing (fewer than 20 NAV observations, no snapshot, an unknown benchmark,
 * no benchmark closes). When it is `ok`, the approximate method is labelled as
 * approximate in a warning banner, the three effects share one bar scale, and
 * the residual/consistency badge says how far the holdings decomposition is
 * from the NAV move. `residual === null` renders as "cannot reconcile", which is
 * different from "does not reconcile".
 */
export function AttributionCard({
  query,
}: {
  query: UseQueryResult<AttributionResponseBody, Error>;
}) {
  const { t } = useI18n();
  const data = query.data;
  const errorStatus = query.error instanceof ApiClientError ? query.error.status : null;

  const aside = data ? (
    <div className="flex flex-wrap items-center gap-1.5">
      {data.status === "ok" ? (
        <Badge variant="outline" className="gap-1 text-[10px]">
          <AlertTriangle className="size-3" aria-hidden />
          {t("analytics.attribution.method.approximate")}
        </Badge>
      ) : null}
      <Badge variant={attributionStatusTone(data.status)} className="shrink-0">
        {t(attributionStatusKey(data.status))}
      </Badge>
    </div>
  ) : null;

  return (
    <AnalyticsPanel
      title={t("analytics.attribution.title")}
      subtitle={t("analytics.attribution.subtitle")}
      aside={aside}
    >
      {query.isPending ? (
        <AnalyticsBlockSkeleton height="h-64" />
      ) : query.isError && query.error ? (
        <AnalyticsError
          title={t("analytics.error.title")}
          detail={t(analyticsErrorKey(errorStatus))}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : data?.status === "unavailable" ? (
        <AnalyticsUnavailable
          title={t("analytics.unavailable.title")}
          note={data.note}
          warnings={data.warnings}
        />
      ) : data?.data ? (
        <AttributionReportView report={data.data} note={data.note} warnings={data.warnings} />
      ) : null}
    </AnalyticsPanel>
  );
}

/** The `ok` report body: headline returns, effect bars, method, meta, segments. */
function AttributionReportView({
  report,
  note,
  warnings,
}: {
  report: NonNullable<AttributionResponseBody["data"]>;
  note?: string;
  warnings: readonly string[];
}) {
  const { t } = useI18n();

  const effects = [
    {
      key: "allocation" as const,
      label: t("analytics.attribution.allocation"),
      value: report.allocation,
    },
    {
      key: "selection" as const,
      label: t("analytics.attribution.selection"),
      value: report.selection,
    },
    {
      key: "interaction" as const,
      label: t("analytics.attribution.interaction"),
      value: report.interaction,
    },
  ];
  const values = effects.map((effect) => effect.value);
  const total = effectsTotal(report);

  const headline = [
    {
      label: t("analytics.attribution.portfolio"),
      value: signedPercent(report.portfolioReturn),
      tone: pnlToneClass(report.portfolioReturn),
    },
    {
      label: t("analytics.attribution.benchmark"),
      value: signedPercent(report.benchmarkReturn),
      tone: pnlToneClass(report.benchmarkReturn),
    },
    {
      label: t("analytics.attribution.active"),
      value: signedPercent(report.activeReturn),
      tone: pnlToneClass(report.activeReturn),
    },
  ];

  const meta = [
    {
      label: t("analytics.attribution.window"),
      value: t("analytics.attribution.windowValue", {
        from: report.window.from,
        to: report.window.to,
        count: report.window.observations,
      }),
    },
    {
      label: t("analytics.attribution.benchmark"),
      value: t("analytics.attribution.benchmarkMeta", {
        symbol: report.benchmark.symbol,
        name: report.benchmark.name,
      }),
    },
    {
      label: t("analytics.attribution.snapshot"),
      value: t("analytics.attribution.snapshotValue", {
        name: report.snapshot.name,
        asOf: report.snapshot.asOf,
      }),
    },
  ];

  return (
    <div className="space-y-4">
      <dl className="grid gap-2 sm:grid-cols-3">
        {headline.map((item) => (
          <div
            key={item.label}
            className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
          >
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">{item.label}</dt>
            <dd className={cn("num mt-0.5 truncate text-[13px]", item.tone)}>{item.value}</dd>
          </div>
        ))}
      </dl>

      <div className="rounded-lg border border-border/60 bg-panel/10 p-3">
        <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
          {t("analytics.attribution.effects")}
        </h3>
        <ul className="mt-2 space-y-2">
          {effects.map((effect) => (
            <li key={effect.key}>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
                <span className="min-w-0 text-[11px] text-muted">{effect.label}</span>
                <span className={cn("num shrink-0 text-[11px]", pnlToneClass(effect.value))}>
                  {signedPercent(effect.value)}
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-panel/40">
                <div
                  className={cn("h-full rounded-full", effectBarClass(effect.value))}
                  style={{ width: `${effectBarPct(effect.value, values)}%` }}
                />
              </div>
            </li>
          ))}
        </ul>

        <div className="mt-3 space-y-1 border-t border-border/50 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-[11px] text-muted">{t("analytics.attribution.total")}</span>
            <span className={cn("num shrink-0 text-[11px]", pnlToneClass(total))}>
              {signedPercent(total)}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
              <span className="truncate" title={t("analytics.attribution.residualHint")}>
                {t("analytics.attribution.residual")}
              </span>
              <Badge variant={residualTone(report.consistent)} className="shrink-0 text-[9px]">
                {t(residualKey(report.consistent))}
              </Badge>
            </span>
            <span className="num shrink-0 text-[11px] text-foreground">
              {report.residual == null ? "—" : signedPercent(report.residual)}
            </span>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2">
        <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-warning">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">
            <span className="font-medium">{t("analytics.attribution.method.approximate")}</span>
            {" — "}
            {t("analytics.attribution.method.approximateBody")}
          </span>
        </p>
        <p className="mt-1 pl-4 text-[9px] text-faint">
          {t("analytics.attribution.method")}: {report.method.label}
        </p>
        {report.method.caveats.length > 0 ? (
          <>
            <h3 className="mt-2 pl-4 text-[9px] uppercase tracking-[0.12em] text-faint">
              {t("analytics.attribution.caveats")}
            </h3>
            <ul className="mt-1 space-y-0.5 pl-4">
              {report.method.caveats.map((caveat) => (
                <li key={caveat} className="break-words text-[10px] leading-relaxed text-muted">
                  · {caveat}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>

      <dl className="grid gap-2 sm:grid-cols-3">
        {meta.map((item) => (
          <div
            key={item.label}
            className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
          >
            <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">{item.label}</dt>
            <dd className="mt-0.5 break-words text-[10px] leading-relaxed text-muted">
              {item.value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className="shrink-0">
          {t(
            report.snapshot.source === "account"
              ? "analytics.attribution.snapshotSource.account"
              : "analytics.attribution.snapshotSource.latest",
          )}
        </Badge>
        <span className="text-[10px] text-faint">{t("analytics.attribution.coverage")}</span>
        <span className="min-w-0 break-words text-[10px] text-muted">
          {t("analytics.attribution.coveragePriced", {
            priced: report.coverage.priced,
            positions: report.coverage.positions,
          })}
          {" · "}
          {t("analytics.attribution.coverageWeight")} {percentOrDash(report.coverage.coveredWeight)}
          {" · "}
          {t("analytics.attribution.coverageCash")} {percentOrDash(report.coverage.cashWeight)}
        </span>
      </div>

      {report.coverage.missingPrices.length > 0 ? (
        <p className="break-words text-[10px] leading-relaxed text-warning">
          {t("analytics.attribution.coverageMissing", {
            symbols: report.coverage.missingPrices.join(", "),
          })}
        </p>
      ) : null}
      {report.coverage.unknownWeights.length > 0 ? (
        <p className="break-words text-[10px] leading-relaxed text-warning">
          {t("analytics.attribution.coverageUnknown", {
            symbols: report.coverage.unknownWeights.join(", "),
          })}
        </p>
      ) : null}

      <div className="min-w-0">
        <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
          {t("analytics.attribution.segments.title")}
        </h3>
        <p className="mt-1 text-[10px] leading-relaxed text-faint">
          {t("analytics.attribution.segments.subtitle")}
        </p>
        {report.segments.length === 0 ? (
          <p className="mt-2 text-[10px] text-faint">{t("analytics.attribution.segments.empty")}</p>
        ) : (
          // A dense decomposition table scrolls inside its own box at 390px; the
          // document width is never widened by it.
          <div className="mt-2 -mx-1 overflow-x-auto px-1">
            <table className="w-full min-w-[30rem] border-collapse text-left text-[10px]">
              <thead>
                <tr className="text-[9px] uppercase tracking-[0.1em] text-faint">
                  <th scope="col" className="py-1.5 pr-2 font-medium">
                    {t("analytics.attribution.segments.col.name")}
                  </th>
                  <th scope="col" className="py-1.5 pr-2 text-right font-medium">
                    {t("analytics.attribution.segments.col.portfolioWeight")}
                  </th>
                  <th scope="col" className="py-1.5 pr-2 text-right font-medium">
                    {t("analytics.attribution.segments.col.benchmarkWeight")}
                  </th>
                  <th scope="col" className="py-1.5 pr-2 text-right font-medium">
                    {t("analytics.attribution.segments.col.portfolioReturn")}
                  </th>
                  <th scope="col" className="py-1.5 pr-2 text-right font-medium">
                    {t("analytics.attribution.segments.col.benchmarkReturn")}
                  </th>
                  <th scope="col" className="py-1.5 text-right font-medium">
                    {t("analytics.attribution.segments.col.total")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.segments.map((segment, index) => (
                  <tr
                    key={`${segment.kind}-${segment.name}-${index}`}
                    className="border-t border-border/40"
                  >
                    <td className="max-w-[10rem] truncate py-1.5 pr-2 text-foreground">
                      {segment.kind === "cash"
                        ? t("analytics.attribution.segments.cash")
                        : segment.name}
                    </td>
                    <td className="num py-1.5 pr-2 text-right text-muted">
                      {percentOrDash(segment.portfolioWeight)}
                    </td>
                    <td className="num py-1.5 pr-2 text-right text-muted">
                      {percentOrDash(segment.benchmarkWeight)}
                    </td>
                    <td className="num py-1.5 pr-2 text-right text-muted">
                      {signedPercent(segment.portfolioReturn)}
                    </td>
                    <td className="num py-1.5 pr-2 text-right text-muted">
                      {signedPercent(segment.benchmarkReturn)}
                    </td>
                    <td className={cn("num py-1.5 text-right", pnlToneClass(segment.total))}>
                      {signedPercent(segment.total)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {warnings.length > 0 ? (
        <div>
          <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("analytics.attribution.warnings")}
          </h3>
          <ul className="mt-1 space-y-0.5">
            {warnings.map((warning) => (
              <li
                key={warning}
                className="flex items-start gap-1.5 text-[10px] leading-relaxed text-warning"
              >
                <AlertTriangle className="mt-px size-3 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{warning}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {note && note.trim().length > 0 ? (
        <p className="flex items-start gap-1.5 border-t border-border/50 pt-2 text-[10px] leading-relaxed text-faint">
          <Info className="mt-px size-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">
            <span className="text-muted">{t("analytics.attribution.note")}: </span>
            {note}
          </span>
        </p>
      ) : null}
    </div>
  );
}
