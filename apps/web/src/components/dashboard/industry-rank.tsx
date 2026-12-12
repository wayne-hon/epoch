"use client";

import { formatPercent } from "@epoch/core";
import { cn } from "@epoch/ui";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";
import type { DeskSource } from "./desk-model";
import { SourceBadge } from "./freshness";
import type { IndustryRankRow } from "./market-map-model";
import { DeskPanel } from "./panel";
import { changeTextClass } from "./treemap-model";
import { useDeskRowCount } from "./use-desk-rows";

/** Row height shared with the pool table (density contract: ≤28px). */
const INDUSTRY_ROW_HEIGHT = 20;
const INDUSTRY_HEAD_HEIGHT = 18;
/** Minimum space kept for the industry distribution strip under the table. */
const DISTRIBUTION_MIN_HEIGHT = 36;
/** Space kept for the two entrance cards under the distribution. */
const ENTRANCES_HEIGHT = 26;

/**
 * Right column, lower half: the industry ranking table plus the whole-market
 * change distribution underneath it.
 *
 * The table is the top ten industries (average change, leading stock) and the
 * distribution chips fill whatever height is left, so the lower-right corner of
 * a 1920×1080 screen is content, not blank. When the whole-market map is not
 * deployed the rows are derived from the fallback treemap groups and the badge
 * says the payload is a cached snapshot.
 */
export function IndustryRankPanel({
  rows,
  source,
  asOf,
  cached,
  className,
}: {
  rows: readonly IndustryRankRow[];
  source: DeskSource;
  asOf: string | null;
  cached: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const [bodyRef, visibleRows] = useDeskRowCount({
    fallback: 10,
    min: 3,
    max: 10,
    rowHeight: INDUSTRY_ROW_HEIGHT,
    headerHeight: INDUSTRY_HEAD_HEIGHT,
    reserve: DISTRIBUTION_MIN_HEIGHT + ENTRANCES_HEIGHT,
  });
  const shown = rows.slice(0, visibleRows);

  return (
    <DeskPanel
      title={t("home.map.industryRank")}
      hint={t("home.map.rankHint", { count: rows.length })}
      badge={<SourceBadge source={source} asOf={asOf} cached={cached} />}
      action={
        <Link
          href="/markets"
          className="text-[9px] leading-4 text-faint transition-colors hover:text-accent"
        >
          {t("home.map.more")}
        </Link>
      }
      className={cn("order-7 min-h-0", className)}
      bodyClassName="flex min-h-0 flex-col"
    >
      <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 shrink-0 overflow-hidden">
          <table className="w-full table-fixed border-collapse text-[10px]">
            <thead>
              <tr className="h-[18px] text-[9px] uppercase tracking-[0.1em] text-faint">
                <th scope="col" className="w-[42%] px-1 text-left font-medium">
                  {t("home.map.industry")}
                </th>
                <th scope="col" className="px-1 text-right font-medium">
                  {t("home.map.avgChange")}
                </th>
                <th scope="col" className="w-[34%] px-1 text-right font-medium">
                  {t("home.map.leader")}
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <tr
                  key={row.industry}
                  style={{ height: INDUSTRY_ROW_HEIGHT }}
                  className="border-t border-border/40 transition-colors hover:bg-panel/40"
                >
                  <td className="max-w-0 px-1 align-middle">
                    <span className="block truncate text-[10px] text-foreground">
                      {row.industry}
                    </span>
                  </td>
                  <td
                    className={cn(
                      "num whitespace-nowrap px-1 text-right align-middle",
                      changeTextClass(row.changePercent),
                    )}
                  >
                    {formatPercent(row.changePercent)}
                  </td>
                  <td className="max-w-0 px-1 align-middle">
                    {row.leader ? (
                      <span className="flex items-baseline justify-end gap-1">
                        <Link
                          href={`/symbols/${encodeURIComponent(row.leader.symbol)}`}
                          className="min-w-0 truncate text-[10px] text-muted transition-colors hover:text-accent"
                          title={`${row.leader.symbol} ${row.leader.name}`}
                        >
                          {row.leader.name}
                        </Link>
                        <span
                          className={cn(
                            "num shrink-0 text-[9px]",
                            changeTextClass(row.leader.changePercent),
                          )}
                        >
                          {formatPercent(row.leader.changePercent)}
                        </span>
                      </span>
                    ) : (
                      <span className="block text-right text-[10px] text-faint">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <IndustryDistribution rows={rows} />

        <div className="mt-1 grid shrink-0 grid-cols-2 gap-1">
          <BoardEntry href="/cockpit" label={t("home.desk.boardCockpit")} />
          <BoardEntry href="/markets" label={t("home.desk.boardMarkets")} />
        </div>
      </div>
    </DeskPanel>
  );
}

/** Compact entrance card shared with the old sentiment block. */
function BoardEntry({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      className="flex items-center justify-between gap-1 rounded border border-border/60 bg-background/40 px-1.5 py-1 text-[9px] font-medium text-muted transition-colors hover:border-border-strong hover:text-foreground"
    >
      <span className="truncate">{label}</span>
    </Link>
  );
}

/**
 * Every industry as a tiny coloured chip (name + average change), sorted like
 * the table. It is the panel's residual space: it wraps instead of overflowing,
 * and the container clips rather than growing the column.
 */
function IndustryDistribution({ rows }: { rows: readonly IndustryRankRow[] }) {
  const { t } = useI18n();
  const up = rows.filter((row) => row.changePercent > 0).length;
  const down = rows.filter((row) => row.changePercent < 0).length;
  return (
    <div className="mt-1 flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border/40 pt-1">
      <div className="flex shrink-0 items-baseline justify-between gap-2 text-[9px] leading-3">
        <span className="text-faint">{t("home.map.industryDistribution")}</span>
        <span className="num shrink-0 text-faint">
          {t("home.map.industriesUpDown", { up, down })}
        </span>
      </div>
      <ul className="mt-0.5 flex min-h-0 flex-1 flex-wrap content-start gap-0.5 overflow-hidden">
        {rows.map((row) => (
          <li key={row.industry} className="min-w-0">
            <span
              className={cn(
                "inline-flex max-w-[7.5rem] items-baseline gap-1 rounded border border-border/40 bg-panel/30 px-1 text-[9px] leading-4",
                changeTextClass(row.changePercent),
              )}
              title={`${row.industry} ${formatPercent(row.changePercent)}`}
            >
              <span className="truncate">{row.industry}</span>
              <span className="num shrink-0 opacity-80">{formatPercent(row.changePercent)}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
