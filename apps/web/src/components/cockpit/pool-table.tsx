"use client";

import { Badge, cn } from "@epoch/ui";
import Link from "next/link";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import type { MarketPoolRow } from "@/lib/queries";
import {
  formatPoolRow,
  POOL_LABEL_KEYS,
  type PoolColumn,
  type PoolTab,
  poolColumns,
} from "./pool-model";
import { ChangeValue } from "./primitives";
import { CockpitEmpty } from "./states";

/** Where the rows on screen came from; every view must say it explicitly. */
export type PoolSource = "biying" | "derived";

const SOURCE_KEYS: Record<PoolSource, TranslationKey> = {
  biying: "cockpit.source.biying",
  derived: "cockpit.source.derived",
};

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
 * A pool table whose columns follow the payload.
 *
 * The vendor publishes a different field set per pool, so `poolColumns` decides
 * which columns exist at all (a strong-pool row has no `sealAmount`, a
 * broken-limit row has no `boardCount`) — the table never paints a column of
 * dashes for a field the pool does not carry. Columns beyond price/change are
 * hidden below `md` so a 390px phone keeps 名称/价格/涨幅 without scrolling the
 * document; the remaining columns live in a local horizontal scroller.
 */
export function PoolTable({
  tab,
  rows,
  source,
}: {
  tab: PoolTab;
  rows: readonly MarketPoolRow[];
  source: PoolSource;
}) {
  const { t, locale } = useI18n();
  const columns = poolColumns(rows);

  return (
    <section
      className="min-w-0 overflow-hidden rounded-xl border border-border/80 bg-surface/40"
      aria-label={t("cockpit.pool.tableLabel")}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
        <h2 className="text-[11px] font-medium text-foreground">{t(POOL_LABEL_KEYS[tab])}</h2>
        <Badge
          variant={source === "biying" ? "accent" : "outline"}
          className="py-0 text-[10px] leading-4"
        >
          {t(SOURCE_KEYS[source])}
        </Badge>
        <span className="num ml-auto shrink-0 text-[10px] text-faint">
          {t("cockpit.pool.rows", { count: rows.length })}
        </span>
      </header>

      {rows.length === 0 ? (
        <CockpitEmpty message={t("cockpit.pool.empty")} />
      ) : (
        <div className="max-w-full overflow-x-auto">
          <table
            className="w-full min-w-[320px] border-collapse text-[12px]"
            aria-label={t("cockpit.pool.tableLabel")}
          >
            <thead className="bg-surface">
              <tr className="h-8 text-[10px] uppercase tracking-[0.14em] text-faint">
                {columns.map((column) => (
                  <th
                    key={column}
                    scope="col"
                    className={cn(
                      "whitespace-nowrap px-2.5 font-medium",
                      column === "name" || column === "sealTime" ? "text-left" : "text-right",
                      column !== "name" && COLUMN_CLASS[column],
                    )}
                  >
                    {t(COLUMN_KEYS[column])}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const cells = formatPoolRow(row, locale);
                return (
                  <tr
                    key={row.symbol}
                    className="h-9 border-t border-border/40 transition-colors hover:bg-panel/40"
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
      )}
    </section>
  );
}

/**
 * Per-column responsive hiding.
 *
 * The two count columns stay on a phone (a 连板 / 炸板次数 number is what the
 * pool is read for), while the wide money and time fields appear as the viewport
 * grows; the table also keeps its own horizontal scroller for anything that
 * still does not fit. Nothing here overflows the document.
 */
const COLUMN_CLASS: Record<PoolColumn, string> = {
  name: "",
  price: "",
  change: "",
  boardCount: "",
  brokenCount: "",
  sealTime: "hidden sm:table-cell",
  sealAmount: "hidden md:table-cell",
  turnoverRate: "hidden lg:table-cell",
  amount: "hidden lg:table-cell",
};

function PoolCell({
  column,
  row,
  cells,
}: {
  column: PoolColumn;
  row: MarketPoolRow;
  cells: ReturnType<typeof formatPoolRow>;
}) {
  const responsive = COLUMN_CLASS[column] || undefined;

  switch (column) {
    case "name":
      return (
        <td className="max-w-[11rem] px-2.5 align-middle">
          <Link
            href={`/symbols/${encodeURIComponent(row.symbol)}`}
            className="block min-w-0 transition-colors hover:text-accent"
            title={`${row.symbol} ${row.name}`}
          >
            <span className="num block truncate text-[12px] font-medium text-foreground">
              {row.symbol}
            </span>
            <span className="block truncate text-[10px] text-faint">{row.name}</span>
          </Link>
        </td>
      );
    case "price":
      return (
        <td className="num whitespace-nowrap px-2.5 text-right align-middle text-[12px] text-foreground">
          {cells.price}
        </td>
      );
    case "change":
      return (
        <td className="whitespace-nowrap px-2.5 text-right align-middle">
          <ChangeValue changePct={row.changePercent} className="text-[12px]" />
        </td>
      );
    case "boardCount":
      return <NumericCell className={responsive} value={cells.boardCount} />;
    case "sealTime":
      return (
        <td
          className={cn(
            "num whitespace-nowrap px-2.5 text-left align-middle text-[11px] text-muted",
            responsive,
          )}
        >
          {cells.sealTime}
        </td>
      );
    case "sealAmount":
      return <NumericCell className={responsive} value={cells.sealAmount} />;
    case "brokenCount":
      return <NumericCell className={responsive} value={cells.brokenCount} />;
    case "turnoverRate":
      return <NumericCell className={responsive} value={cells.turnoverRate} />;
    case "amount":
      return <NumericCell className={responsive} value={cells.amount} />;
  }
}

function NumericCell({ value, className }: { value: string; className?: string }) {
  return (
    <td
      className={cn(
        "num whitespace-nowrap px-2.5 text-right align-middle text-[11px] text-muted",
        className,
      )}
    >
      {value}
    </td>
  );
}

/**
 * Source banner shown when the primary (Biying) pool is unavailable and the
 * cockpit falls back to the derived daily-bar snapshot. The text names both
 * sources so a derived row can never be mistaken for a live pool row.
 */
export function PoolSourceNote({ source }: { source: PoolSource }) {
  const { t } = useI18n();
  return (
    <div className="rounded-lg border border-dashed border-border/80 bg-surface/30 px-3 py-2 text-[11px] leading-relaxed text-muted">
      <span className="font-medium text-foreground">{t(SOURCE_KEYS[source])}</span>
      <span className="mx-1 text-faint">·</span>
      {source === "derived" ? t("cockpit.pool.fallbackNote") : t("cockpit.pool.liveNote")}
    </div>
  );
}
