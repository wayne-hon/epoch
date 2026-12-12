"use client";

import { Badge } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import type { PaperFill } from "@/lib/queries";
import { moneyOrDash, numberOrDash, sideKey, sideTone } from "./format";
import { PaperEmpty, PaperPanel } from "./states";

/** The API returns every fill inside the evidence window; the table shows 20. */
const MAX_ROWS = 20;

/**
 * Recent fills (newest first) with the A-share side colours: buy is red and
 * sell is green, encoded once in `sideTone`. The table scrolls horizontally
 * inside its card at phone widths instead of widening the document.
 */
export function FillsTable({ fills }: { fills: PaperFill[] }) {
  const { t, formatDate } = useI18n();
  const recent = fills.slice(-MAX_ROWS).reverse();

  // A fill stores a trading day, not an instant: render the date only.
  const dayLabel = (iso: string) =>
    formatDate(`${iso}T00:00:00Z`, {
      timeZone: "UTC",
      dateStyle: "short",
      timeStyle: undefined,
    });

  return (
    <PaperPanel
      title={t("paper.fills.title")}
      subtitle={t("paper.fills.subtitle")}
      aside={
        <Badge variant="outline">
          {t("paper.fills.count", { shown: recent.length, total: fills.length })}
        </Badge>
      }
    >
      {fills.length === 0 ? (
        <PaperEmpty title={t("paper.fills.empty.title")} body={t("paper.fills.empty.body")} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm" aria-label={t("paper.fills.aria")}>
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                <th className="px-2 py-2 font-medium">{t("paper.fills.col.date")}</th>
                <th className="px-2 py-2 font-medium">{t("paper.fills.col.symbol")}</th>
                <th className="px-2 py-2 font-medium">{t("paper.fills.col.side")}</th>
                <th className="px-2 py-2 text-right font-medium">{t("paper.fills.col.qty")}</th>
                <th className="px-2 py-2 text-right font-medium">{t("paper.fills.col.price")}</th>
                <th className="px-2 py-2 text-right font-medium">
                  {t("paper.fills.col.notional")}
                </th>
                <th className="px-2 py-2 text-right font-medium">{t("paper.fills.col.fee")}</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((fill) => (
                <tr key={fill.id} className="border-t border-border/60 hover:bg-panel/20">
                  <td className="num whitespace-nowrap px-2 py-2 text-[11px] text-muted">
                    {dayLabel(fill.date)}
                  </td>
                  <td className="px-2 py-2">
                    <span className="num block max-w-[9rem] truncate text-[11px] text-foreground">
                      {fill.symbol}
                    </span>
                  </td>
                  <td className="px-2 py-2">
                    <Badge variant={sideTone(fill.side)}>{t(sideKey(fill.side))}</Badge>
                  </td>
                  <td className="num whitespace-nowrap px-2 py-2 text-right text-[11px] text-muted">
                    {numberOrDash(fill.qty, 2)}
                  </td>
                  <td className="num whitespace-nowrap px-2 py-2 text-right text-[11px] text-muted">
                    {moneyOrDash(fill.price)}
                  </td>
                  <td className="num whitespace-nowrap px-2 py-2 text-right text-[11px] text-foreground">
                    {moneyOrDash(fill.notional)}
                  </td>
                  <td className="num whitespace-nowrap px-2 py-2 text-right text-[11px] text-faint">
                    {moneyOrDash(fill.fee)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </PaperPanel>
  );
}
