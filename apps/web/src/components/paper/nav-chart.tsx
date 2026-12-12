"use client";

import { Badge, cn } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import type { PaperNavPoint } from "@/lib/queries";
import {
  lineCoordinates,
  moneyOrDash,
  pnlToneClass,
  signedPercent,
  trendToneClass,
  valueToY,
} from "./format";
import { PaperEmpty, PaperPanel } from "./states";

const GRID_LINES = [20, 50, 80];

/**
 * Lightweight NAV line for the 60-day evidence window.
 *
 * Rendered as an inline SVG (no charting dependency) so it is cheap on the
 * paper page and never wider than its card at 390 px. The SVG keeps a `0 0 100
 * 100` viewBox, so the line stretches to the container while
 * `vector-effect="non-scaling-stroke"` keeps the stroke crisp. The A-share tone
 * comes from `trendToneClass`: a rising window is red, a falling one is green,
 * and a flat one stays muted.
 */
export function NavChart({
  points,
  initialCapital,
}: {
  points: PaperNavPoint[];
  initialCapital: number;
}) {
  const { t } = useI18n();

  if (points.length === 0) {
    return (
      <PaperPanel title={t("paper.chart.title")} subtitle={t("paper.chart.subtitle")}>
        <PaperEmpty title={t("paper.chart.empty.title")} body={t("paper.chart.empty.body")} />
      </PaperPanel>
    );
  }

  const values = points.map((point) => point.nav);
  const first = points[0] as PaperNavPoint;
  const last = points[points.length - 1] as PaperNavPoint;
  const coordinates = lineCoordinates(values);
  const linePath = coordinates
    .map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
    .join(" ");
  const areaPath = coordinates.length > 1 ? `${linePath} L100,100 L0,100 Z` : "";
  const baselineY = valueToY(initialCapital, values);
  const high = Math.max(...values);
  const low = Math.min(...values);
  const windowReturn = first.nav > 0 ? last.nav / first.nav - 1 : null;

  // The axis prints the month-day part of the stored trading day (`MM-DD`).
  // `formatDate` deliberately cannot be used here: `i18n.formatDate` always
  // supplies a `dateStyle`, and Intl rejects mixing a date style with explicit
  // month/day components, which would throw at render time.
  const dayLabel = (iso: string) => iso.slice(5, 10);

  return (
    <PaperPanel
      title={t("paper.chart.title")}
      subtitle={t("paper.chart.subtitle")}
      aside={<Badge variant="outline">{t("paper.chart.points", { count: points.length })}</Badge>}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[10px] text-faint">
        <span className="num min-w-0 truncate">
          {t("paper.chart.range", {
            from: dayLabel(first.date),
            to: dayLabel(last.date),
          })}
        </span>
        <span className="shrink-0">
          {t("paper.chart.windowReturn")}
          {": "}
          <span
            className={cn("num", windowReturn == null ? "text-muted" : pnlToneClass(windowReturn))}
          >
            {signedPercent(windowReturn)}
          </span>
        </span>
      </div>

      <div className="relative mt-2 h-40 w-full sm:h-48">
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className={cn("h-full w-full", trendToneClass(values))}
          role="img"
          aria-label={t("paper.chart.aria", {
            from: dayLabel(first.date),
            to: dayLabel(last.date),
          })}
        >
          {GRID_LINES.map((y) => (
            <line
              key={y}
              x1={0}
              x2={100}
              y1={y}
              y2={y}
              className="text-border"
              stroke="currentColor"
              strokeWidth={0.4}
              vectorEffect="non-scaling-stroke"
              opacity={0.7}
            />
          ))}
          {baselineY !== null ? (
            <line
              x1={0}
              x2={100}
              y1={baselineY}
              y2={baselineY}
              className="text-faint"
              stroke="currentColor"
              strokeWidth={1}
              strokeDasharray="1.2 1.2"
              vectorEffect="non-scaling-stroke"
              opacity={0.9}
            />
          ) : null}
          {areaPath ? <path d={areaPath} fill="currentColor" opacity={0.08} /> : null}
          {linePath ? (
            <path
              d={linePath}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {coordinates.length === 1 && coordinates[0] ? (
            // A single observation has no line to draw; a short round-capped
            // segment stays a visible dot on the stretched viewBox.
            <line
              x1={coordinates[0].x - 1.2}
              x2={coordinates[0].x + 1.2}
              y1={coordinates[0].y}
              y2={coordinates[0].y}
              stroke="currentColor"
              strokeWidth={4}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/60 pt-2 text-[10px] text-faint">
        <span>
          {t("paper.chart.high")} <span className="num text-muted">{moneyOrDash(high)}</span>
        </span>
        <span>
          {t("paper.chart.low")} <span className="num text-muted">{moneyOrDash(low)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-px w-3 border-t border-dashed border-faint" />
          {t("paper.chart.baseline")}{" "}
          <span className="num text-muted">{moneyOrDash(initialCapital)}</span>
        </span>
        <span className="ml-auto">
          {t("paper.overview.latestNav")}{" "}
          <span className="num text-muted">{moneyOrDash(last.nav)}</span>
        </span>
      </div>
    </PaperPanel>
  );
}
