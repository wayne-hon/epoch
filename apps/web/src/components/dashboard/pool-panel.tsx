"use client";

import { formatPercent } from "@epoch/core";
import { cn } from "@epoch/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatPoolRow, type PoolColumn, poolColumns } from "@/components/cockpit/pool-model";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import type { MarketPoolRow } from "@/lib/queries";
import { shortDate } from "./desk-model";
import { SourceBadge } from "./freshness";
import { DeskPanel } from "./panel";
import { useDeskRowCount } from "./use-desk-rows";

/** Where the limit-up rows came from, mirroring the cockpit's source labels. */
export type PoolSource = "biying" | "derived";

/** Row height of the compact desk tables (≤28px is the density contract). */
export const DESK_ROW_HEIGHT = 22;
/** Height of a compact table head. */
export const DESK_TABLE_HEAD_HEIGHT = 18;
/** Minimum height kept for the board ladder under the table. */
const LADDER_MIN_HEIGHT = 46;

const COLUMN_KEYS: Record<PoolColumn, TranslationKey> = {
  name: "cockpit.table.name",
  price: "cockpit.table.price",
  change: "cockpit.table.change",
  boardCount: "cockpit.table.boardCount",
  sealTime: "cockpit.table.sealTime",
  sealAmount: "cockpit.table.sealAmount",
  brokenCount: "cockpit.table.brokenCount",
  turnoverRate: "cockpit.table.turnoverRate",
  amount: "cockpit.table.amount",
};

/**
 * Columns kept on the desk's narrow pool table.
 *
 * The full cockpit table carries every pool column; the desk's right column is
 * 380 px, so the count/rate columns that only some pools publish are dropped.
 * Which of the remaining columns exist still follows the payload, so a derived
 * fallback table never paints an empty seal column.
 */
const DESK_COLUMNS: readonly PoolColumn[] = ["name", "price", "change", "boardCount", "sealTime"];

/** Sentiment counts shown under the ladder; `null` = the pool could not be read. */
export interface PoolStats {
  limitUp: number | null;
  broken: number | null;
  strong: number | null;
}

/**
 * Right column, upper half: the limit-up pool plus the board-count ladder.
 *
 * The table shows the top rows that actually fit the panel (measured at runtime,
 * capped at twelve per the desk contract) and the ladder below it grows into the
 * leftover height, so a 1080px viewport never ends in a blank strip. Every row
 * is a real link target — the whole row navigates, the name cell is a keyboard
 * link — and the whole block names its source and snapshot date.
 */
export function PoolPanel({
  rows,
  source,
  date,
  stats,
  className,
}: {
  rows: readonly MarketPoolRow[];
  source: PoolSource;
  date: string | null;
  stats: PoolStats;
  className?: string;
}) {
  const { t } = useI18n();
  const [bodyRef, visibleRows] = useDeskRowCount({
    fallback: 12,
    max: 12,
    min: 3,
    rowHeight: DESK_ROW_HEIGHT,
    headerHeight: DESK_TABLE_HEAD_HEIGHT,
    reserve: LADDER_MIN_HEIGHT,
  });

  return (
    <DeskPanel
      title={t("home.desk.pools")}
      hint={t("home.desk.poolsTop", { count: 12 })}
      badge={<SourceBadge source={source === "biying" ? "pools" : "boards"} asOf={date} cached />}
      action={
        <Link
          href="/cockpit"
          className="text-[9px] leading-4 text-faint transition-colors hover:text-accent"
        >
          {t("home.map.tickerMore")}
        </Link>
      }
      className={cn("order-6 min-h-0", className)}
      bodyClassName="flex min-h-0 flex-col"
    >
      <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col">
        <PoolTable rows={rows} visibleRows={visibleRows} />
        <PoolLadder rows={rows} stats={stats} source={source} date={date} />
      </div>
    </DeskPanel>
  );
}

/** Compact pool table: fixed 22px rows, `visibleRows` of them, nothing scrolls. */
function PoolTable({ rows, visibleRows }: { rows: readonly MarketPoolRow[]; visibleRows: number }) {
  const { t, locale } = useI18n();
  const router = useRouter();

  if (rows.length === 0) {
    return (
      <p className="grid min-h-[80px] flex-1 place-items-center px-2 text-center text-[10px] text-faint">
        {t("home.desk.poolEmpty")}
      </p>
    );
  }

  const available = poolColumns(rows);
  const columns = DESK_COLUMNS.filter((column) => available.includes(column));
  const shown = rows.slice(0, visibleRows);

  return (
    <div className="shrink-0 overflow-hidden">
      <table className="w-full table-fixed border-collapse text-[10px]">
        <thead>
          <tr className="h-[18px] text-[9px] uppercase tracking-[0.1em] text-faint">
            {columns.map((column) => (
              <th
                key={column}
                scope="col"
                className={cn(
                  "whitespace-nowrap px-1 font-medium",
                  column === "name" ? "w-[38%] text-left" : "text-right",
                  column === "sealTime" && "hidden 2xl:table-cell",
                )}
              >
                {t(COLUMN_KEYS[column])}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => {
            const cells = formatPoolRow(row, locale);
            return (
              <tr
                key={row.symbol}
                onClick={() => router.push(`/symbols/${encodeURIComponent(row.symbol)}`)}
                style={{ height: DESK_ROW_HEIGHT }}
                className="cursor-pointer border-t border-border/40 transition-colors hover:bg-panel/40"
              >
                {columns.map((column) => (
                  <PoolCell key={column} column={column} row={row} cells={cells} />
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PoolCell({
  column,
  row,
  cells,
}: {
  column: PoolColumn;
  row: MarketPoolRow;
  cells: ReturnType<typeof formatPoolRow>;
}) {
  switch (column) {
    case "name":
      return (
        <td className="max-w-0 px-1 align-middle">
          <Link
            href={`/symbols/${encodeURIComponent(row.symbol)}`}
            onClick={(event) => event.stopPropagation()}
            className="flex min-w-0 items-baseline gap-1 transition-colors hover:text-accent"
            title={`${row.symbol} ${row.name}`}
          >
            <span className="truncate text-[10px] font-medium text-foreground">{row.name}</span>
            <span className="num shrink-0 text-[8px] text-faint">{row.symbol}</span>
          </Link>
        </td>
      );
    case "price":
      return (
        <td className="num whitespace-nowrap px-1 text-right align-middle text-foreground">
          {cells.price}
        </td>
      );
    case "change":
      return (
        <td
          className={cn(
            "num whitespace-nowrap px-1 text-right align-middle",
            row.changePercent > 0 ? "text-down" : row.changePercent < 0 ? "text-up" : "text-muted",
          )}
        >
          {formatPercent(row.changePercent)}
        </td>
      );
    case "boardCount":
      return (
        <td className="num whitespace-nowrap px-1 text-right align-middle text-muted">
          {cells.boardCount}
        </td>
      );
    case "sealTime":
      return (
        <td className="num hidden whitespace-nowrap px-1 text-right align-middle text-muted 2xl:table-cell">
          {cells.sealTime}
        </td>
      );
    case "sealAmount":
    case "brokenCount":
    case "turnoverRate":
    case "amount":
      return (
        <td className="num whitespace-nowrap px-1 text-right align-middle text-muted">
          {cells[column]}
        </td>
      );
  }
}

/** Board-count buckets of the ladder: first board, 2, 3 and 4+. */
const LADDER_BUCKETS: ReadonlyArray<{ key: string; labelKey: TranslationKey }> = [
  { key: "1", labelKey: "home.map.tier1" },
  { key: "2", labelKey: "home.map.tier2" },
  { key: "3", labelKey: "home.map.tier3" },
  { key: "4+", labelKey: "home.map.tier4" },
];

/** Counts the number of rows in each ladder bucket; `null` when no row has a count. */
export function ladderCounts(
  rows: readonly MarketPoolRow[],
): Array<{ key: string; labelKey: TranslationKey; count: number | null }> {
  const hasBoardCount = rows.some(
    (row) => typeof row.boardCount === "number" && Number.isFinite(row.boardCount),
  );
  return LADDER_BUCKETS.map((bucket) => {
    if (!hasBoardCount) return { ...bucket, count: null };
    const count = rows.filter((row) => {
      const boards = row.boardCount ?? 1;
      if (bucket.key === "4+") return boards >= 4;
      return boards === Number(bucket.key);
    }).length;
    return { ...bucket, count };
  });
}

function PoolLadder({
  rows,
  stats,
  source,
  date,
}: {
  rows: readonly MarketPoolRow[];
  stats: PoolStats;
  source: PoolSource;
  date: string | null;
}) {
  const { t } = useI18n();
  const buckets = ladderCounts(rows);
  const max = buckets.reduce((peak, bucket) => Math.max(peak, bucket.count ?? 0), 0);
  return (
    <div className="flex min-h-[46px] flex-1 flex-col justify-end border-t border-border/40 px-2 pb-0.5 pt-1">
      <div className="flex shrink-0 items-baseline justify-between gap-2 text-[9px] leading-3">
        <span className="shrink-0 text-faint">{t("home.map.boardTiers")}</span>
        <span className="num min-w-0 truncate text-right text-faint">
          {t("home.map.poolStats", {
            up: stats.limitUp ?? "—",
            broken: stats.broken ?? "—",
            strong: stats.strong ?? "—",
          })}
        </span>
      </div>
      <ul className="mt-1 grid min-h-0 flex-1 grid-cols-4 items-end gap-1.5">
        {buckets.map((bucket) => (
          <li key={bucket.key} className="flex h-full min-h-0 flex-col justify-end gap-0.5">
            <span className="num text-center text-[9px] leading-3 text-muted">
              {bucket.count ?? "—"}
            </span>
            <span className="flex min-h-0 flex-1 items-end">
              <span
                aria-hidden
                className="block w-full rounded-sm bg-accent/55"
                style={{
                  height:
                    bucket.count === null || max === 0
                      ? 2
                      : `${Math.max(8, Math.round((bucket.count / max) * 100))}%`,
                }}
              />
            </span>
            <span className="truncate text-center text-[8px] leading-3 text-faint">
              {t(bucket.labelKey)}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-0.5 shrink-0 truncate text-[8px] leading-3 text-faint">
        {source === "biying" ? t("home.pools.source") : t("home.desk.poolDerived")}
        {date ? ` · ${shortDate(date) ?? ""}` : null}
      </p>
    </div>
  );
}
