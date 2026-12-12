"use client";

import { Badge, cn } from "@epoch/ui";
import type { ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import type { PaperAccountDetail } from "@/lib/queries";
import {
  gateStatusKey,
  gateTone,
  moneyOrDash,
  numberOrDash,
  percentOrDash,
  pnlToneClass,
  signedPercent,
} from "./format";
import { PaperPanel } from "./states";

interface OverviewStat {
  label: string;
  value: string;
  title?: string;
  mono?: boolean;
  tone?: string;
}

/**
 * Account overview: the six numbers an operator checks first.
 *
 * The cumulative return prefers the stored `pnlPct` of the latest NAV (return
 * against the account's own initial capital) and falls back to the gate metric
 * (return across the evidence window) when the stored value is missing. Max
 * drawdown is a positive magnitude from the gate, so it is printed unsigned.
 *
 * `actions` is the slot for the write surface that belongs to the overview (the
 * portfolio derivation): keeping it inside the card means its notices share the
 * card's layout and cannot overflow the page header on a 390px screen.
 */
export function AccountOverview({
  detail,
  actions,
}: {
  detail: PaperAccountDetail;
  actions?: ReactNode;
}) {
  const { t, formatDate } = useI18n();
  const { account, nav, gates } = detail;
  const latest = nav.at(-1);
  const paper = gates.paper;
  const cumulativeReturn = latest?.pnlPct ?? paper.metrics.cumulativeReturn;

  const stats: OverviewStat[] = [
    {
      label: t("paper.overview.strategy"),
      value: account.strategyId,
      title: account.strategyId,
      mono: true,
    },
    {
      label: t("paper.overview.initialCapital"),
      value: moneyOrDash(account.initialCapital),
    },
    {
      label: t("paper.overview.latestNav"),
      value: moneyOrDash(latest?.nav),
    },
    {
      label: t("paper.overview.return"),
      value: signedPercent(cumulativeReturn),
      tone: cumulativeReturn == null ? undefined : pnlToneClass(cumulativeReturn),
    },
    {
      label: t("paper.overview.drawdown"),
      value: percentOrDash(paper.metrics.maxDrawdown),
    },
    {
      label: t("paper.overview.days"),
      value: numberOrDash(paper.metrics.days),
    },
  ];

  return (
    <PaperPanel
      title={t("paper.overview.title")}
      subtitle={t("paper.overview.subtitle")}
      aside={<Badge variant={gateTone(paper.status)}>{t(gateStatusKey(paper.status))}</Badge>}
    >
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map((stat) => (
          <div
            key={stat.label}
            className="min-w-0 rounded-lg border border-border/60 bg-panel/20 px-3 py-2.5"
          >
            <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">{stat.label}</dt>
            <dd
              className={cn(
                "mt-1 truncate text-[13px] text-foreground",
                stat.mono ? "num text-[11px]" : "num",
                stat.tone,
              )}
              title={stat.title ?? stat.value}
            >
              {stat.value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/60 pt-3 text-[10px] text-faint">
        <span>
          {t("paper.overview.asOf")}
          {": "}
          <span className="num text-muted">
            {latest
              ? formatDate(`${latest.date}T00:00:00Z`, {
                  timeZone: "UTC",
                  dateStyle: "medium",
                  // `formatDate` defaults to date+time; a trading day is a day,
                  // so drop the time style explicitly.
                  timeStyle: undefined,
                })
              : "—"}
          </span>
        </span>
        <span>
          {t("paper.overview.cash")}
          {": "}
          <span className="num text-muted">{moneyOrDash(latest?.cash)}</span>
        </span>
        <span>
          {t("paper.overview.positions")}
          {": "}
          <span className="num text-muted">{moneyOrDash(latest?.positionsValue)}</span>
        </span>
        <span className="ml-auto">
          {t("paper.account.createdAt", {
            date: formatDate(account.createdAt, {
              timeZone: "UTC",
              dateStyle: "medium",
              timeStyle: undefined,
            }),
          })}
        </span>
      </div>

      {actions ? (
        <div className="mt-3 min-w-0 border-t border-border/60 pt-3">{actions}</div>
      ) : null}
    </PaperPanel>
  );
}
