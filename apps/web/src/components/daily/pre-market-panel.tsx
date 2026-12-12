"use client";

import type { InstrumentSummary, MarketOverview } from "@epoch/core";
import { formatCompact, formatPercent, formatPrice } from "@epoch/core";
import { Badge, Card, CardContent, CardHeader, CardTitle, cn } from "@epoch/ui";
import { ArrowDownRight, ArrowUpRight, CalendarClock } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { dailyToneClass, deriveTriggers, deriveUniverseScan, type TriggerRow } from "@/lib/daily";
import { marketLabelKey, useI18n } from "@/lib/i18n";

/**
 * Pre-market checklist. Every block is derived from `overviewQuery` /
 * `instrumentsQuery` — the panel adds ordering and labelling, never new data.
 * Trigger levels come from today's range and are labelled as a proxy, because
 * the quote contract carries no setup levels yet.
 */
export function PreMarketPanel({
  overview,
  universe,
  universePending,
}: {
  overview: MarketOverview;
  universe: readonly InstrumentSummary[] | undefined;
  universePending: boolean;
}) {
  const { t, formatDate, formatNumber } = useI18n();
  const triggers = deriveTriggers(overview.watchlist);
  const scan = universe ? deriveUniverseScan(universe) : null;
  const breadthTotal =
    overview.breadth.advancing + overview.breadth.declining + overview.breadth.unchanged || 1;
  const advancingShare = (overview.breadth.advancing / breadthTotal) * 100;
  const decliningShare = (overview.breadth.declining / breadthTotal) * 100;

  return (
    <div className="min-w-0 space-y-4">
      <div className="min-w-0">
        <h2 className="text-sm font-medium tracking-tight text-foreground">
          {t("daily.pre.title")}
        </h2>
        <p className="mt-1 text-[11px] leading-relaxed text-faint">{t("daily.pre.subtitle")}</p>
      </div>

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("daily.pre.session.title")}</CardTitle>
          <Badge variant="accent" className="shrink-0 gap-1.5">
            <CalendarClock className="size-3" />
            {t(`session.${overview.session.status}`, {
              market: t(marketLabelKey(overview.market)),
            })}
          </Badge>
        </CardHeader>
        <CardContent className="py-3">
          <span className="num text-[11px] text-faint">
            {overview.session.nextEventAt
              ? t("daily.pre.session.next", { time: formatDate(overview.session.nextEventAt) })
              : t("session.noCalendar")}
          </span>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("daily.pre.idx.title")}</CardTitle>
          {/* A/D follows the same A-share swap as the numbers: ratio above 1 is red. */}
          <Badge variant={overview.breadth.advanceDeclineRatio >= 1 ? "down" : "up"}>
            {t("daily.pre.breadth.ratio", {
              value: formatNumber(overview.breadth.advanceDeclineRatio, {
                maximumFractionDigits: 2,
              }),
            })}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-3 py-4">
          {overview.indices.length === 0 ? (
            <p className="text-xs text-faint">{t("daily.pre.idx.empty")}</p>
          ) : (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {overview.indices.map((index) => (
                <Link
                  key={index.symbol}
                  href={`/symbols/${encodeURIComponent(index.symbol)}`}
                  className="min-w-0 rounded-lg border border-border/60 bg-background/40 p-2.5 transition-colors hover:border-border-strong"
                >
                  <div className="truncate text-[11px] font-medium text-muted">{index.symbol}</div>
                  <div className="num mt-1 text-sm text-foreground">
                    {formatPrice(index.quote.price, index.currency)}
                  </div>
                  <div
                    className={cn(
                      "num mt-0.5 text-[11px]",
                      dailyToneClass(index.quote.changePercent),
                    )}
                  >
                    {formatPercent(index.quote.changePercent)}
                  </div>
                </Link>
              ))}
            </div>
          )}

          <div>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[10px] uppercase tracking-[0.14em] text-faint">
              <span>{t("daily.pre.breadth.label")}</span>
              <span className="num normal-case tracking-normal">
                {t("daily.pre.breadth.value", {
                  advancing: formatNumber(overview.breadth.advancing),
                  declining: formatNumber(overview.breadth.declining),
                  unchanged: formatNumber(overview.breadth.unchanged),
                })}
              </span>
            </div>
            <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-panel">
              {/* A-share tone: advancing is the red token, declining the green one. */}
              <div className="h-full bg-down/80" style={{ width: `${advancingShare}%` }} />
              <div className="h-full bg-up/80" style={{ width: `${decliningShare}%` }} />
              <div className="h-full flex-1 bg-border" />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("daily.pre.movers.title")}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 py-3 sm:grid-cols-2">
          <MoverColumn
            label={t("daily.pre.movers.gainers")}
            instruments={overview.movers.gainers}
          />
          <MoverColumn label={t("daily.pre.movers.losers")} instruments={overview.movers.losers} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>{t("daily.pre.watch.title")}</CardTitle>
            <p className="mt-1 text-[11px] leading-relaxed text-faint">
              {t("daily.pre.watch.subtitle")}
            </p>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {triggers.length === 0 ? (
            <p className="px-5 py-6 text-center text-xs text-faint">{t("daily.pre.watch.empty")}</p>
          ) : (
            <ul className="divide-y divide-border/60">
              {triggers.map((row) => (
                <TriggerItem key={row.instrument.symbol} row={row} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="items-center">
          <div className="min-w-0">
            <CardTitle>{t("daily.pre.scan.title")}</CardTitle>
            {universe ? (
              <p className="mt-1 text-[11px] text-faint">
                {t("daily.pre.scan.subtitle", { count: formatNumber(universe.length) })}
              </p>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="py-3">
          {universePending ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={index} className="h-12 rounded-md bg-panel/40" />
              ))}
            </div>
          ) : !scan || scan.tracked === 0 ? (
            <p className="text-xs text-faint">{t("daily.pre.scan.empty")}</p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <ScanStat
                  label={t("daily.pre.scan.advancing")}
                  value={formatNumber(scan.advancing)}
                />
                <ScanStat
                  label={t("daily.pre.scan.declining")}
                  value={formatNumber(scan.declining)}
                />
                <ScanStat label={t("daily.pre.scan.flat")} value={formatNumber(scan.flat)} />
                <ScanStat label={t("daily.pre.scan.tracked")} value={formatNumber(scan.tracked)} />
              </div>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
                <span className="num">
                  {t("daily.pre.scan.median", { value: formatPercent(scan.medianChange) })}
                </span>
                <span className="num">
                  {t("daily.pre.scan.turnover", { value: formatCompact(scan.totalTurnover) })}
                </span>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <p className="rounded-lg border border-border/50 bg-surface/30 px-3 py-2 text-[10px] leading-relaxed text-faint">
        {t("daily.pre.disclaimer")}
      </p>
    </div>
  );
}

function MoverColumn({
  label,
  instruments,
}: {
  label: string;
  instruments: readonly InstrumentSummary[];
}) {
  const { t } = useI18n();
  return (
    <div className="min-w-0">
      <div className="px-1 pb-1 text-[10px] uppercase tracking-[0.16em] text-faint">{label}</div>
      {instruments.length === 0 ? (
        <p className="px-1 py-2 text-[11px] text-faint">{t("daily.pre.movers.empty")}</p>
      ) : (
        <ul>
          {instruments.slice(0, 4).map((instrument) => {
            const Icon = instrument.quote.changePercent >= 0 ? ArrowUpRight : ArrowDownRight;
            return (
              <li key={instrument.symbol}>
                <Link
                  href={`/symbols/${encodeURIComponent(instrument.symbol)}`}
                  className="flex items-center justify-between gap-2 rounded-md px-1 py-1.5 transition-colors hover:bg-panel/50"
                >
                  <span className="min-w-0">
                    <span className="num block truncate text-[11px] font-medium text-foreground">
                      {instrument.symbol}
                    </span>
                    <span className="block truncate text-[10px] text-faint">{instrument.name}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="num block text-[11px] text-foreground">
                      {formatPrice(instrument.quote.price, instrument.currency)}
                    </span>
                    <span
                      className={cn(
                        "flex items-center justify-end gap-0.5 text-[10px]",
                        dailyToneClass(instrument.quote.changePercent),
                      )}
                    >
                      <Icon className="size-2.5" />
                      {formatPercent(instrument.quote.changePercent)}
                    </span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function TriggerItem({ row }: { row: TriggerRow }) {
  const { t } = useI18n();
  const { instrument } = row;
  const upLabel = `${t("daily.pre.watch.up", {
    price: formatPrice(row.up, instrument.currency),
  })} · ${t("daily.pre.watch.continue")}`;
  const downLabel = `${t("daily.pre.watch.down", {
    price: formatPrice(row.down, instrument.currency),
  })} · ${t("daily.pre.watch.review")}`;
  return (
    <li className="px-4 py-2.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Link
            href={`/symbols/${encodeURIComponent(instrument.symbol)}`}
            className="num block truncate text-[12px] font-medium text-foreground transition-colors hover:text-accent"
          >
            {instrument.symbol}
          </Link>
          <span className="block truncate text-[10px] text-faint">{instrument.name}</span>
        </div>
        <div className="shrink-0 text-right">
          <div className="num text-[12px] text-foreground">
            {formatPrice(instrument.quote.price, instrument.currency)}
          </div>
          <div className={cn("num text-[10px]", dailyToneClass(instrument.quote.changePercent))}>
            {formatPercent(instrument.quote.changePercent)}
          </div>
        </div>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
        <TriggerPill>{upLabel}</TriggerPill>
        <TriggerPill>{downLabel}</TriggerPill>
      </div>
    </li>
  );
}

function TriggerPill({ children }: { children: ReactNode }) {
  return (
    <span className="rounded border border-border/60 px-1.5 py-0.5 text-muted">{children}</span>
  );
}

function ScanStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border/50 bg-background/40 px-2.5 py-1.5">
      <div className="text-[9px] uppercase tracking-[0.14em] text-faint">{label}</div>
      <div className="num mt-0.5 text-[13px] text-foreground">{value}</div>
    </div>
  );
}

export function PreMarketSkeleton() {
  return (
    <div className="min-w-0 space-y-4">
      {Array.from({ length: 4 }).map((_, index) => (
        <Card key={index} className="p-5">
          <div className="h-3 w-24 rounded bg-panel/50" />
          <div className="mt-3 h-3 w-full rounded bg-panel/30" />
          <div className="mt-2 h-3 w-2/3 rounded bg-panel/30" />
        </Card>
      ))}
    </div>
  );
}
