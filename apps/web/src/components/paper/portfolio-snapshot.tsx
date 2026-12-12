"use client";

import { Badge, cn, Skeleton } from "@epoch/ui";
import { PieChart } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { PaperPortfolioSnapshot } from "@/lib/queries";
import {
  moneyOrDash,
  numberOrDash,
  percentOrDash,
  sumPortfolioWeights,
  topPortfolioPositions,
  tradingDayInstant,
  weightBarPct,
} from "./format";
import { PaperEmpty, PaperError, PaperPanel } from "./states";

/** The card shows the five largest weights; the rest is summarised as a count. */
const TOP_WEIGHTS = 5;

interface PortfolioSnapshotCardProps {
  /** Latest snapshot: the derive response, else the stored `paper:<id>` book. */
  snapshot: PaperPortfolioSnapshot | null;
  /** The stored snapshot is still being read (and nothing was derived yet). */
  loading: boolean;
  /** Read failure; a 404 is rendered as the empty state, not here. */
  error: unknown;
  notFound: boolean;
  onRetry: () => void;
  /** GATE 02 is `pending`, so the empty state points at the gate relationship. */
  gatePending: boolean;
}

/**
 * Portfolio snapshot card: the bridge between fills and the gates.
 *
 * It renders the three states itself — skeleton while the stored book is being
 * read, empty state that points at the evidence to record, error with a retry —
 * and otherwise the snapshot's `asOf` / NAV / cash / position count plus the top
 * five weights. Weights are fractions of NAV, so the weight total is printed next
 * to the list and the remainder is cash: a book that does not sum to 1 is shown
 * as it is instead of being normalised into a nicer-looking number.
 */
export function PortfolioSnapshotCard({
  snapshot,
  loading,
  error,
  notFound,
  onRetry,
  gatePending,
}: PortfolioSnapshotCardProps) {
  const { t, formatDate } = useI18n();

  if (!snapshot && loading) {
    return (
      <PaperPanel title={t("paper.portfolio.title")} subtitle={t("paper.portfolio.subtitle")}>
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
      </PaperPanel>
    );
  }

  if (!snapshot && error && !notFound) {
    return <PaperError title={t("paper.portfolio.error.title")} error={error} onRetry={onRetry} />;
  }

  if (!snapshot) {
    return (
      <PaperPanel title={t("paper.portfolio.title")} subtitle={t("paper.portfolio.subtitle")}>
        <PaperEmpty
          icon={PieChart}
          title={t("paper.portfolio.empty.title")}
          body={
            gatePending ? t("paper.portfolio.empty.gatePending") : t("paper.portfolio.empty.body")
          }
        />
      </PaperPanel>
    );
  }

  const positions = snapshot.positions;
  const asOfText = formatDate(tradingDayInstant(snapshot.asOf), {
    timeZone: "UTC",
    dateStyle: "medium",
    // A trading day is a day: drop the default time style instead of printing 00:00.
    timeStyle: undefined,
  });
  const weightTotal = sumPortfolioWeights(positions);
  const top = topPortfolioPositions(positions, TOP_WEIGHTS);
  const hidden = Math.max(0, positions.length - top.length);

  const stats = [
    { label: t("paper.portfolio.asOf"), value: asOfText },
    { label: t("paper.portfolio.nav"), value: moneyOrDash(snapshot.nav) },
    { label: t("paper.portfolio.cash"), value: moneyOrDash(snapshot.cash) },
    { label: t("paper.portfolio.positions"), value: numberOrDash(positions.length) },
  ];

  return (
    <PaperPanel
      title={t("paper.portfolio.title")}
      subtitle={t("paper.portfolio.subtitle")}
      aside={
        <Badge variant={weightTotal === null ? "outline" : "accent"} className="shrink-0">
          {t("paper.portfolio.weightTotal")} {percentOrDash(weightTotal, 2)}
        </Badge>
      }
    >
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stats.map((stat) => (
          <div
            key={stat.label}
            className="min-w-0 rounded-lg border border-border/60 bg-panel/20 px-3 py-2"
          >
            <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">{stat.label}</dt>
            <dd className="num mt-1 truncate text-[13px] text-foreground" title={stat.value}>
              {stat.value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="mt-3 min-w-0 border-t border-border/60 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("paper.portfolio.topWeights", { count: top.length })}
          </h3>
          <span className="num shrink-0 text-[10px] text-muted">
            {t("paper.portfolio.weightTotal")} {percentOrDash(weightTotal, 2)}
          </span>
        </div>

        {top.length === 0 ? (
          <p className="mt-1.5 text-[10px] leading-relaxed text-faint">
            {t("paper.portfolio.cashOnly")}
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {top.map((row) => (
              <li key={row.symbol} className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className="num min-w-0 flex-1 truncate text-[11px] text-foreground"
                    title={row.symbol}
                  >
                    {row.symbol}
                  </span>
                  <span
                    className={cn(
                      "num shrink-0 text-[11px]",
                      row.weight === null ? "text-faint" : "text-foreground",
                    )}
                  >
                    {row.weight === null
                      ? t("paper.portfolio.noWeight")
                      : percentOrDash(row.weight, 2)}
                  </span>
                </div>
                <div className="mt-1 h-1 overflow-hidden rounded-full bg-panel/70">
                  <div
                    className="h-full rounded-full bg-accent/70"
                    style={{ width: `${weightBarPct(row.weight)}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}

        {hidden > 0 ? (
          <p className="mt-2 text-[10px] text-faint">
            {t("paper.portfolio.otherPositions", { count: hidden })}
          </p>
        ) : null}
      </div>

      {snapshot.note ? (
        <p className="mt-3 break-words border-t border-border/60 pt-2 text-[10px] leading-relaxed text-faint">
          {t("paper.portfolio.note")}: <span className="text-muted">{snapshot.note}</span>
        </p>
      ) : null}
    </PaperPanel>
  );
}
