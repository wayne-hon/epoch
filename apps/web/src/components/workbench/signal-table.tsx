"use client";

import { formatCompact, formatPercent, formatPrice } from "@epoch/core";
import { Button, cn, Skeleton } from "@epoch/ui";
import { ArrowDown, ArrowUp, ArrowUpDown, Inbox } from "lucide-react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";
import type { SortDirection, WorkbenchRow, WorkbenchSort, WorkbenchSortKey } from "@/lib/workbench";
import { ChangeValue, LevelBadge, StrengthMeter } from "./primitives";

type Align = "left" | "right";

export function SignalTable({
  rows,
  selectedSymbol,
  onSelect,
  onOpen,
  sort,
  onSortChange,
  onClearFilters,
}: {
  rows: WorkbenchRow[];
  selectedSymbol: string | null;
  onSelect: (row: WorkbenchRow) => void;
  onOpen: (symbol: string) => void;
  sort: WorkbenchSort;
  onSortChange: (sort: WorkbenchSort) => void;
  onClearFilters: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-border/80 bg-surface/40">
      <div className="max-w-full overflow-x-auto lg:max-h-[42dvh] lg:overflow-y-auto xl:max-h-[46dvh]">
        <table className="w-full min-w-[360px] border-collapse text-[12px] xl:min-w-[980px]">
          <thead className="sticky top-0 z-10 bg-surface">
            <tr className="h-8 text-[10px] uppercase tracking-[0.14em] text-faint">
              <SortableHead
                label={t("workbench.table.symbol")}
                sortKey="symbol"
                sort={sort}
                onSort={onSortChange}
                align="left"
              />
              <SortableHead
                label={t("workbench.table.name")}
                sortKey="name"
                sort={sort}
                onSort={onSortChange}
                align="left"
                className="hidden sm:table-cell"
              />
              <SortableHead
                label={t("workbench.table.last")}
                sortKey="price"
                sort={sort}
                onSort={onSortChange}
              />
              <SortableHead
                label={t("workbench.table.change")}
                sortKey="change"
                sort={sort}
                onSort={onSortChange}
              />
              <SortableHead
                label={t("workbench.table.turnover")}
                sortKey="turnover"
                sort={sort}
                onSort={onSortChange}
                className="hidden md:table-cell"
              />
              <SortableHead
                label={t("workbench.table.turnoverChange")}
                sortKey="turnoverMultiple"
                sort={sort}
                onSort={onSortChange}
                title={t("workbench.table.turnoverChangeHint")}
                className="hidden xl:table-cell"
              />
              <SortableHead
                label={t("workbench.table.strength")}
                sortKey="strength"
                sort={sort}
                onSort={onSortChange}
              />
              <th
                scope="col"
                className="hidden px-2.5 text-left font-medium xl:table-cell"
                title={t("workbench.table.turnoverChangeHint")}
              >
                {t("workbench.table.evidence")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const { instrument } = row;
              const selected = instrument.symbol === selectedSymbol;
              const momentum = t("workbench.evidence.momentum", {
                value: formatPercent(row.momentum),
              });
              const activity = t("workbench.evidence.activity", {
                multiple: row.turnoverMultiple.toFixed(1),
              });
              const amplitude = t("workbench.evidence.amplitude", {
                value: formatPercent(row.amplitude),
              });
              const limits = `${t("workbench.limit.proxy")} · ${t("workbench.limit.sample")}`;
              return (
                <tr
                  key={instrument.symbol}
                  data-workbench-row
                  data-selected={selected}
                  aria-selected={selected}
                  onClick={() => onSelect(row)}
                  onDoubleClick={() => onOpen(instrument.symbol)}
                  className={cn(
                    "h-9 cursor-pointer border-t border-border/40 transition-colors hover:bg-panel/40",
                    selected && "bg-panel/70 hover:bg-panel/70",
                  )}
                >
                  <td className="px-2.5 align-middle">
                    <div className="flex items-center gap-2">
                      <span className="grid size-5 shrink-0 place-items-center rounded border border-border/70 bg-panel/50 font-mono text-[8px] text-muted">
                        {instrument.symbol.slice(0, 2)}
                      </span>
                      <Link
                        href={`/symbols/${encodeURIComponent(instrument.symbol)}`}
                        onClick={(event) => event.stopPropagation()}
                        className="num text-[12px] font-medium text-foreground transition-colors hover:text-accent"
                        title={t("workbench.inspector.open")}
                      >
                        {instrument.symbol}
                      </Link>
                    </div>
                  </td>
                  <td className="hidden max-w-[140px] px-2.5 align-middle sm:table-cell">
                    <span className="block truncate text-[11px] text-muted" title={instrument.name}>
                      {instrument.name}
                    </span>
                  </td>
                  <td className="num px-2.5 text-right align-middle text-[12px] text-foreground">
                    {formatPrice(instrument.quote.price, instrument.currency)}
                  </td>
                  <td className="px-2.5 text-right align-middle">
                    <ChangeValue direction={row.direction} className="text-[12px]">
                      {formatPercent(instrument.quote.changePercent)}
                    </ChangeValue>
                  </td>
                  <td className="num hidden px-2.5 text-right align-middle text-[11px] text-muted md:table-cell">
                    {formatCompact(row.turnover, instrument.currency)}
                  </td>
                  <td
                    className="num hidden px-2.5 text-right align-middle text-[11px] text-muted xl:table-cell"
                    title={t("workbench.table.turnoverChangeHint")}
                  >
                    {row.turnoverMultiple.toFixed(1)}×
                  </td>
                  <td className="px-2.5 align-middle">
                    <StrengthMeter strength={row.strength} level={row.level} compact />
                  </td>
                  <td
                    className="hidden max-w-[300px] px-2.5 align-middle xl:table-cell"
                    title={`${momentum} · ${activity} · ${amplitude} · ${limits}`}
                  >
                    <div className="flex flex-col justify-center gap-0.5">
                      <div className="flex items-center gap-1.5">
                        <LevelBadge level={row.level} />
                        <span className="truncate text-[10px] text-muted">{momentum}</span>
                      </div>
                      <span className="truncate text-[9px] text-faint">
                        {activity} · {limits}
                      </span>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 border-t border-border/40 px-4 py-16 text-center">
            <Inbox className="size-5 text-faint" />
            <p className="text-xs text-muted">{t("workbench.table.empty")}</p>
            <Button variant="outline" size="sm" onClick={onClearFilters}>
              {t("workbench.table.emptyAction")}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-border/60 px-3 py-1.5 text-[10px] text-faint">
        <span className="truncate">{t("workbench.table.keysHint")}</span>
        <span className="num shrink-0">{t("workbench.table.rows", { count: rows.length })}</span>
      </div>
    </div>
  );
}

export function SignalTableSkeleton() {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={t("workbench.table.loading")}
      className="overflow-hidden rounded-xl border border-border/80 bg-surface/40"
    >
      <div className="flex items-center gap-3 border-b border-border/60 px-3 py-2">
        <Skeleton className="h-2.5 w-14" />
        <Skeleton className="h-2.5 w-24" />
        <Skeleton className="ml-auto h-2.5 w-12" />
      </div>
      <div>
        {Array.from({ length: 12 }).map((_, index) => (
          <div
            key={index}
            className="flex h-9 items-center gap-3 border-t border-border/30 px-3 first:border-t-0"
          >
            <Skeleton className="h-3 w-28" />
            <Skeleton className="hidden h-3 w-20 sm:block" />
            <Skeleton className="ml-auto h-3 w-16" />
            <Skeleton className="h-3 w-12" />
            <Skeleton className="hidden h-3 w-16 md:block" />
            <Skeleton className="h-3 w-10" />
          </div>
        ))}
      </div>
    </div>
  );
}

function SortableHead({
  label,
  sortKey,
  sort,
  onSort,
  align = "right",
  className,
  title,
}: {
  label: string;
  sortKey: WorkbenchSortKey;
  sort: WorkbenchSort;
  onSort: (sort: WorkbenchSort) => void;
  align?: Align;
  className?: string;
  title?: string;
}) {
  const active = sort.key === sortKey;
  const Icon = active ? (sort.direction === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  const ariaSort = active ? (sort.direction === "asc" ? "ascending" : "descending") : "none";
  const toggle = () =>
    onSort({
      key: sortKey,
      direction:
        active && sort.direction === "desc"
          ? "asc"
          : active
            ? "desc"
            : isTextKey(sortKey)
              ? "asc"
              : "desc",
    } satisfies { key: WorkbenchSortKey; direction: SortDirection });

  return (
    <th
      scope="col"
      aria-sort={ariaSort}
      title={title}
      className={cn(
        "whitespace-nowrap px-2.5 font-medium",
        align === "right" ? "text-right" : "text-left",
        className,
      )}
    >
      <button
        type="button"
        onClick={toggle}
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

function isTextKey(key: WorkbenchSortKey): boolean {
  return key === "symbol" || key === "name";
}
