"use client";

import { formatPrice } from "@epoch/core";
import { Button, cn, Input } from "@epoch/ui";
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { MarketBoardRow } from "@/lib/queries";
import {
  type BoardSort,
  type BoardSortKey,
  DEFAULT_BOARD_SORT,
  filterBoardRows,
  hasTurnover,
  sortBoardRows,
} from "./helpers";
import { ChangeValue, StreakBadge } from "./primitives";
import { CockpitEmpty } from "./states";

/**
 * Pre-market limit-up table: searchable, sortable by change/streak, one row per
 * derived board. Columns disappear below `lg` so a phone keeps 代码/现价/涨幅/连板
 * and never scrolls the document sideways; the turnover column only exists when
 * the source actually carries a turnover ratio.
 */
export function BoardTable({
  rows,
  onOpen,
}: {
  rows: MarketBoardRow[];
  onOpen: (symbol: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<BoardSort>(DEFAULT_BOARD_SORT);

  const showTurnover = hasTurnover(rows);
  const visible = useMemo(
    () => sortBoardRows(filterBoardRows(rows, query), sort),
    [rows, query, sort],
  );

  const toggleSort = (key: BoardSortKey) =>
    setSort((current) =>
      current.key === key
        ? { key, direction: current.direction === "desc" ? "asc" : "desc" }
        : { key, direction: "desc" },
    );

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-border/80 bg-surface/40">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="relative min-w-0 flex-1 sm:flex-none">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("cockpit.search.placeholder")}
            aria-label={t("cockpit.search.placeholder")}
            className="h-8 w-full pl-8 text-xs sm:w-56"
          />
        </div>
        <span className="num ml-auto shrink-0 text-[10px] text-faint">
          {t("cockpit.table.rows", { count: visible.length })}
        </span>
      </div>

      <div className="max-w-full overflow-x-auto lg:max-h-[58dvh] lg:overflow-y-auto">
        <table
          className={cn(
            "w-full min-w-[340px] border-collapse text-[12px]",
            showTurnover && "lg:min-w-[720px]",
          )}
          aria-label={t("cockpit.table.label")}
        >
          <thead className="sticky top-0 z-10 bg-surface">
            <tr className="h-8 text-[10px] uppercase tracking-[0.14em] text-faint">
              <th scope="col" className="px-2.5 text-left font-medium">
                {t("cockpit.table.symbol")}
              </th>
              <th scope="col" className="hidden px-2.5 text-left font-medium sm:table-cell">
                {t("cockpit.table.name")}
              </th>
              <th scope="col" className="px-2.5 text-right font-medium">
                {t("cockpit.table.price")}
              </th>
              <SortableHead
                label={t("cockpit.table.change")}
                sortKey="change"
                sort={sort}
                onSort={toggleSort}
              />
              <th
                scope="col"
                className="hidden px-2.5 text-right font-medium md:table-cell"
                title={t("cockpit.limitUp.note")}
              >
                {t("cockpit.table.limitPrice")}
              </th>
              <SortableHead
                label={t("cockpit.table.consecutive")}
                sortKey="consecutive"
                sort={sort}
                onSort={toggleSort}
              />
              {showTurnover ? (
                <th
                  scope="col"
                  className="hidden px-2.5 text-right font-medium lg:table-cell"
                  title={t("cockpit.disclaimer")}
                >
                  {t("cockpit.table.turnover")}
                </th>
              ) : null}
              <th scope="col" className="hidden px-2.5 text-left font-medium xl:table-cell">
                {t("cockpit.table.evidence")}
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr
                key={row.symbol}
                onClick={() => onOpen(row.symbol)}
                className="h-9 cursor-pointer border-t border-border/40 transition-colors hover:bg-panel/40"
              >
                <td className="px-2.5 align-middle">
                  <Link
                    href={`/symbols/${encodeURIComponent(row.symbol)}`}
                    onClick={(event) => event.stopPropagation()}
                    className="num text-[12px] font-medium text-foreground transition-colors hover:text-accent"
                  >
                    {row.symbol}
                  </Link>
                </td>
                <td className="hidden max-w-[140px] px-2.5 align-middle sm:table-cell">
                  <span className="block truncate text-[11px] text-muted" title={row.name}>
                    {row.name}
                  </span>
                </td>
                <td className="num px-2.5 text-right align-middle text-[12px] text-foreground">
                  {formatPrice(row.price, "CNY")}
                </td>
                <td className="px-2.5 text-right align-middle">
                  <ChangeValue changePct={row.changePct} className="text-[12px]" />
                </td>
                <td
                  className="num hidden px-2.5 text-right align-middle text-[11px] text-muted md:table-cell"
                  title={`${t("cockpit.evidence.derived")} · ${t("cockpit.evidence.noBid")}`}
                >
                  {formatPrice(row.limitPrice, "CNY")}
                </td>
                <td className="px-2.5 text-left align-middle">
                  <StreakBadge consecutive={row.consecutive} />
                </td>
                {showTurnover ? (
                  <td className="num hidden px-2.5 text-right align-middle text-[11px] text-muted lg:table-cell">
                    {typeof row.turnover === "number" && Number.isFinite(row.turnover)
                      ? `${(row.turnover * 100).toFixed(1)}%`
                      : "—"}
                  </td>
                ) : null}
                <td className="hidden max-w-[260px] px-2.5 align-middle xl:table-cell">
                  <span className="block truncate text-[10px] text-faint">
                    {t("cockpit.evidence.derived")} · {t("cockpit.evidence.noBid")}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {visible.length === 0 ? (
          <CockpitEmpty
            message={
              query.trim()
                ? t("cockpit.table.emptySearch", { query: query.trim() })
                : t("cockpit.table.empty")
            }
            action={
              query ? (
                <Button variant="outline" size="sm" onClick={() => setQuery("")}>
                  {t("cockpit.table.emptyAction")}
                </Button>
              ) : null
            }
          />
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-border/60 px-3 py-1.5 text-[10px] text-faint">
        <span className="truncate">{t("cockpit.table.keysHint")}</span>
        <span className="num shrink-0">{t("cockpit.table.rows", { count: visible.length })}</span>
      </div>
    </div>
  );
}

function SortableHead({
  label,
  sortKey,
  sort,
  onSort,
}: {
  label: string;
  sortKey: BoardSortKey;
  sort: BoardSort;
  onSort: (key: BoardSortKey) => void;
}) {
  const active = sort.key === sortKey;
  const Icon = active ? (sort.direction === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  const ariaSort = active ? (sort.direction === "asc" ? "ascending" : "descending") : "none";

  return (
    <th
      scope="col"
      aria-sort={ariaSort}
      className="whitespace-nowrap px-2.5 text-right font-medium"
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          "inline-flex items-center gap-1 transition-colors hover:text-foreground",
          active && "text-foreground",
        )}
      >
        {label}
        <Icon className="size-2.5" />
      </button>
    </th>
  );
}
