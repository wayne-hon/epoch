"use client";

import { formatPercent, formatPrice, formatVolume } from "@epoch/core";
import { cn } from "@epoch/ui";
import Link from "next/link";
import { Sparkline } from "@/components/charts/sparkline";
import type { IndexBadgeState, IndexQuoteTone } from "@/components/overview/live-indices";
import { QuoteStatusBadge } from "@/components/overview/quote-status-badge";
import { useI18n } from "@/lib/i18n";
import type { DeskSource } from "./desk-model";
import { breadthBarRatio, maxBreadthCount } from "./desk-model";
import { SourceBadge } from "./freshness";
import type { MapBreadthRow } from "./market-map-model";
import { DeskPanel } from "./panel";

/** One index tile of the left column. */
export interface IndexTile {
  symbol: string;
  name: string;
  price: number;
  changePercent: number;
  currency: string;
  /** Freshness tone of this row, derived from its print clock. */
  tone: IndexQuoteTone;
}

/** One mini sparkline row of the index trend panel. */
export interface PulseRow {
  symbol: string;
  name: string;
  changePercent: number;
  points: number[];
}

const TONE_DOT: Record<IndexQuoteTone, string> = {
  live: "bg-up",
  delayed: "bg-warning",
  cached: "bg-faint",
  closed: "bg-faint",
};

/** A-share change tone: rising prints red, falling green. */
export function changeToneClass(changePercent: number): string {
  if (changePercent > 0) return "text-down";
  if (changePercent < 0) return "text-up";
  return "text-muted";
}

/**
 * Left column: index tiles, index trend sparklines, the market-width histogram
 * and the aggregated turnover with the up/down/flat counts.
 *
 * The four blocks share the column's fixed height: the two middle panels are
 * `flex-1` and their rows are grids with `minmax(0,1fr)`, so the sparklines and
 * the nine breadth bars grow into a taller viewport instead of leaving a blank
 * strip. Nothing scrolls inside the column — on a short viewport the bars get
 * shorter, they never push the page.
 */
export function IndexPanel({
  tiles,
  stripBadge,
  stripTime,
  pulse,
  pulseSource,
  pulseAsOf,
  breadth,
  breadthAsOf,
  breadthSource,
  breadthCached,
  breadthHint,
  volume,
  up,
  down,
  flat,
  tracked,
  overviewAsOf,
}: {
  tiles: readonly IndexTile[];
  stripBadge: IndexBadgeState | null;
  stripTime: string | null;
  pulse: readonly PulseRow[];
  pulseSource: DeskSource;
  pulseAsOf: string | null;
  breadth: readonly MapBreadthRow[];
  breadthAsOf: string | null;
  breadthSource: DeskSource;
  breadthCached: boolean;
  /** Says whether the histogram is the whole market or only the painted nodes. */
  breadthHint: string;
  volume: number | null;
  up: number | null;
  down: number | null;
  flat: number | null;
  tracked: number | null;
  overviewAsOf: string | null;
}) {
  const { t } = useI18n();

  return (
    <>
      <DeskPanel
        title={t("home.desk.indices")}
        badge={
          stripBadge ? (
            <QuoteStatusBadge badge={stripBadge} time={stripTime} showTime={false} />
          ) : null
        }
        action={
          <Link
            href="/markets"
            className="text-[9px] leading-4 text-faint transition-colors hover:text-accent"
          >
            {t("home.allMarkets")}
          </Link>
        }
        className="order-1 shrink-0"
        bodyClassName="p-1"
      >
        {tiles.length === 0 ? (
          <p className="px-1 py-4 text-center text-[10px] text-faint">
            {t("home.desk.unavailable")}
          </p>
        ) : (
          <ul className="grid h-full grid-cols-2 grid-rows-2 gap-1">
            {tiles.map((tile) => (
              <li key={tile.symbol} className="min-h-0 min-w-0">
                <Link
                  href={`/symbols/${encodeURIComponent(tile.symbol)}`}
                  className="group flex h-full min-w-0 flex-col justify-center rounded-md border border-border/60 bg-background/40 px-1.5 py-1 transition-colors hover:border-border-strong"
                >
                  <span className="flex items-center justify-between gap-1">
                    <span className="num truncate text-[9px] leading-3 text-faint">
                      {tile.symbol}
                    </span>
                    <span
                      aria-hidden
                      className={cn("size-1 shrink-0 rounded-full", TONE_DOT[tile.tone])}
                    />
                  </span>
                  <span className="mt-0.5 flex items-baseline justify-between gap-1">
                    <span className="num truncate text-[13px] font-medium leading-4 text-foreground">
                      {formatPrice(tile.price, tile.currency)}
                    </span>
                    <span
                      className={cn(
                        "num shrink-0 text-[10px] leading-3",
                        changeToneClass(tile.changePercent),
                      )}
                    >
                      {formatPercent(tile.changePercent)}
                    </span>
                  </span>
                  <span className="truncate text-[9px] leading-3 text-muted">{tile.name}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </DeskPanel>

      {pulse.length > 0 ? (
        <DeskPanel
          title={t("home.desk.pulse")}
          hint={t("home.desk.pulseTrendCount", { count: pulse[0]?.points.length ?? 0 })}
          badge={<SourceBadge source={pulseSource} asOf={pulseAsOf} />}
          className="order-3 min-h-0 flex-1 lg:order-2"
          bodyClassName="grid grid-rows-[repeat(4,minmax(0,1fr))] p-0.5"
        >
          {pulse.slice(0, 4).map((row) => {
            const positive = row.changePercent >= 0;
            return (
              <Link
                key={row.symbol}
                href={`/symbols/${encodeURIComponent(row.symbol)}`}
                className="group flex min-h-0 items-center gap-1.5 rounded px-1 transition-colors hover:bg-panel/40"
              >
                <span className="num w-16 shrink-0 truncate text-[9px] leading-3 text-muted">
                  {row.symbol}
                </span>
                <span className="h-full min-h-0 min-w-0 flex-1 py-0.5">
                  <Sparkline
                    values={row.points}
                    positive={positive}
                    strokeWidth={1.2}
                    ariaLabel={row.name}
                  />
                </span>
                <span
                  className={cn(
                    "num w-12 shrink-0 text-right text-[9px] leading-3",
                    changeToneClass(row.changePercent),
                  )}
                >
                  {formatPercent(row.changePercent)}
                </span>
              </Link>
            );
          })}
        </DeskPanel>
      ) : null}

      {breadth.length > 0 ? (
        <DeskPanel
          title={t("home.breadth.title")}
          hint={breadthHint}
          badge={<SourceBadge source={breadthSource} asOf={breadthAsOf} cached={breadthCached} />}
          className="order-2 min-h-0 flex-1 lg:order-3"
          bodyClassName="flex flex-col px-2 py-1"
        >
          <BreadthHistogram rows={breadth} />
        </DeskPanel>
      ) : null}

      <DeskPanel
        title={t("home.tapeVolume")}
        badge={<SourceBadge source={overviewAsOf ? "overview" : "none"} asOf={overviewAsOf} />}
        className="order-4 shrink-0"
        bodyClassName="flex items-center gap-3 px-2 py-1"
      >
        <div className="min-w-0">
          <div className="num text-[13px] font-medium leading-4 tracking-tight text-foreground">
            {volume === null ? "—" : formatVolume(volume)}
          </div>
          <div className="truncate text-[9px] leading-3 text-faint">
            {tracked !== null ? t("home.across", { count: tracked }) : t("home.desk.turnoverNote")}
          </div>
        </div>
        {up !== null && down !== null && flat !== null ? (
          <div className="ml-auto flex shrink-0 items-baseline gap-2 text-[9px] leading-3">
            <span className="text-down">
              {t("home.breadth.advancing")} <span className="num">{up}</span>
            </span>
            <span className="text-up">
              {t("home.breadth.declining")} <span className="num">{down}</span>
            </span>
            <span className="text-muted">
              {t("home.desk.unchanged")} <span className="num">{flat}</span>
            </span>
          </div>
        ) : null}
      </DeskPanel>
    </>
  );
}

function BreadthHistogram({ rows }: { rows: readonly MapBreadthRow[] }) {
  const { t } = useI18n();
  const max = maxBreadthCount(rows);
  return (
    <ul
      className="grid min-h-0 flex-1"
      style={{ gridTemplateRows: `repeat(${Math.max(rows.length, 1)}, minmax(0, 1fr))` }}
    >
      {rows.map((row) => (
        <li key={row.key} className="flex min-h-0 items-center gap-1.5">
          <span className="w-16 shrink-0 truncate text-[9px] leading-3 text-muted">
            {t(row.labelKey)}
          </span>
          <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-panel/70">
            <span
              className={cn("block h-full rounded-full", row.barClass)}
              style={{ width: `${Math.round(breadthBarRatio(row.count, max) * 100)}%` }}
            />
          </span>
          <span
            className={cn(
              "num w-7 shrink-0 text-right text-[9px] leading-3",
              row.count === null ? "text-faint" : row.textClass,
            )}
          >
            {row.count === null ? "—" : row.count}
          </span>
        </li>
      ))}
    </ul>
  );
}
