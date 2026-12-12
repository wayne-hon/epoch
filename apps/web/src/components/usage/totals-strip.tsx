"use client";

import { Badge, Card } from "@epoch/ui";
import { Info, Wallet } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { AgentBudgetView, AgentUsageReport } from "@/lib/queries";
import {
  budgetExhausted,
  budgetRatio,
  budgetTone,
  formatTokens,
  sharePercent,
  usageBreakdown,
  usageSourceKey,
} from "./format";

/**
 * Top strip of the cost report: total / measured / estimated tokens plus the
 * newest session's budget.
 *
 * The measured-vs-estimated bar is the point of the block: an estimate must
 * never look like a measured number. When the deployed API does not split the
 * two, the bar falls back to session flags and says so in the hint.
 */
export function TotalsStrip({
  report,
  budget,
  budgetLoading,
  budgetError,
  sessionTitle,
}: {
  report: AgentUsageReport;
  budget: AgentBudgetView | null;
  budgetLoading: boolean;
  budgetError: boolean;
  sessionTitle?: string;
}) {
  const { t } = useI18n();
  const breakdown = usageBreakdown(report);
  const measured = breakdown.real + breakdown.estimated;
  const realShare = measured > 0 ? breakdown.real / measured : 0;
  const estimatedShare = measured > 0 ? breakdown.estimated / measured : 0;
  const unlimited = budget !== null && budget.limit === 0;

  return (
    <Card className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-4 py-3.5 sm:px-5 sm:py-4">
        <div className="min-w-0">
          <h2 className="text-sm font-medium tracking-tight text-foreground">
            {t("usage.totals.title")}
          </h2>
          <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
            {t("usage.totals.subtitle")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Badge variant="neutral" className="num">
            {t("usage.totals.sessions", { count: report.sessions.length })}
          </Badge>
          {report.events !== null ? (
            <Badge variant="neutral" className="num">
              {t("usage.totals.events", { count: report.events.length })}
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-px bg-border/60 sm:grid-cols-3">
        <div className="bg-surface/40 px-4 py-3.5 sm:px-5">
          <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("usage.totals.total")}
          </div>
          <div className="num mt-1 text-lg text-foreground">{formatTokens(breakdown.total)}</div>
          <div className="mt-0.5 text-[10px] text-faint">{t("usage.totals.totalHint")}</div>
        </div>
        <div className="bg-surface/40 px-4 py-3.5 sm:px-5">
          <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("usage.totals.real")}
          </div>
          <div className="num mt-1 text-lg text-foreground">{formatTokens(breakdown.real)}</div>
          <div className="mt-0.5 text-[10px] text-faint">{t("usage.totals.realHint")}</div>
        </div>
        <div className="bg-surface/40 px-4 py-3.5 sm:px-5">
          <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("usage.totals.estimated")}
          </div>
          <div className="num mt-1 text-lg text-muted">{formatTokens(breakdown.estimated)}</div>
          <div className="mt-0.5 text-[10px] text-faint">{t("usage.totals.estimatedHint")}</div>
        </div>
      </div>

      <div className="space-y-2 px-4 py-3.5 sm:px-5">
        {breakdown.total === 0 ? (
          <p className="text-[11px] leading-relaxed text-muted">{t("usage.totals.noUsage")}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[10px]">
              <span className="num text-muted">
                {t("usage.totals.measuredShare", { percent: sharePercent(realShare) })}
              </span>
              <span className="num text-faint">
                {t("usage.totals.estimatedShare", { percent: sharePercent(estimatedShare) })}
              </span>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-panel/70">
              <div className="bg-up" style={{ width: `${realShare * 100}%` }} aria-hidden="true" />
              <div
                className="bg-warning"
                style={{ width: `${estimatedShare * 100}%` }}
                aria-hidden="true"
              />
            </div>
          </>
        )}
        <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
          <Info className="mt-px size-3 shrink-0" aria-hidden />
          {t(usageSourceKey(breakdown.source))}
        </p>
      </div>

      {budget !== null ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/60 px-4 py-3 sm:px-5">
          <Wallet className="size-3.5 shrink-0 text-accent" aria-hidden />
          <span className="text-[11px] font-medium text-foreground">{t("usage.budget.title")}</span>
          {sessionTitle ? (
            <span className="num min-w-0 max-w-full truncate text-[10px] text-faint">
              {t("usage.budget.session", { title: sessionTitle })}
            </span>
          ) : null}
          {unlimited ? (
            <>
              <Badge variant={budgetTone(budget)}>{t("usage.budget.unlimited")}</Badge>
              <span className="num text-[10px] text-muted">{formatTokens(budget.used)} tokens</span>
            </>
          ) : (
            <>
              <span className="num text-[10px] text-muted">
                {t("usage.budget.usage", {
                  used: formatTokens(budget.used),
                  limit: formatTokens(budget.limit),
                })}
              </span>
              {budget.remaining !== null ? (
                <span className="num text-[10px] text-faint">
                  {t("usage.budget.remaining", {
                    remaining: formatTokens(budget.remaining),
                  })}
                </span>
              ) : null}
              <Badge variant={budgetTone(budget)} className="num">
                {budgetExhausted(budget)
                  ? t("usage.budget.exhausted")
                  : t("usage.budget.percent", {
                      percent: sharePercent(budgetRatio(budget)),
                    })}
              </Badge>
            </>
          )}
        </div>
      ) : budgetLoading ? (
        <div className="border-t border-border/60 px-4 py-3 text-[10px] text-faint sm:px-5">
          {t("usage.loading")}
        </div>
      ) : budgetError ? (
        <p className="border-t border-border/60 px-4 py-3 text-[10px] leading-relaxed text-faint sm:px-5">
          {t("usage.budget.unavailable")}
        </p>
      ) : null}
    </Card>
  );
}
