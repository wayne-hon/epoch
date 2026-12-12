"use client";

import { formatPercent } from "@epoch/core";
import { Badge, buttonVariants, cn } from "@epoch/ui";
import { ArrowUpRight, FlaskConical } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";
import { useI18n } from "@/lib/i18n";
import type { WorkbenchRow } from "@/lib/workbench";
import { LevelBadge } from "./primitives";

const MAX_CANDIDATES = 3;

/**
 * Turns the strongest rows into a small hypothesis queue.
 *
 * The queue is deliberately read-only: a real submission needs samples, costs
 * and trial counts, which the research domain will own. The panel exists so the
 * table's "what" always lands next to "what would prove it".
 */
export function HypothesisPanel({
  rows,
  selectedSymbol,
  onSelect,
}: {
  rows: WorkbenchRow[];
  selectedSymbol: string | null;
  onSelect: (row: WorkbenchRow) => void;
}) {
  const { t } = useI18n();

  const candidates = useMemo(
    () =>
      [...rows]
        .filter((row) => row.level !== "cold")
        .sort((a, b) => b.strength - a.strength)
        .slice(0, MAX_CANDIDATES),
    [rows],
  );

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border/80 bg-surface/40">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-foreground">{t("workbench.hypothesis.title")}</h2>
          <p className="mt-0.5 text-[10px] leading-relaxed text-faint">
            {t("workbench.hypothesis.subtitle")}
          </p>
        </div>
        <Badge variant="outline">{t("workbench.table.rows", { count: candidates.length })}</Badge>
      </header>

      {candidates.length === 0 ? (
        <p className="px-3 py-6 text-center text-[11px] text-faint">
          {t("workbench.hypothesis.empty")}
        </p>
      ) : (
        <div className="grid gap-px bg-border/40 md:grid-cols-2 xl:grid-cols-3">
          {candidates.map((row, index) => {
            const { instrument } = row;
            const symbol = encodeURIComponent(instrument.symbol);
            const selected = instrument.symbol === selectedSymbol;
            const body = t("workbench.hypothesis.body", {
              symbol: instrument.symbol,
              change: formatPercent(instrument.quote.changePercent),
              momentum: formatPercent(row.momentum),
            });
            return (
              <article
                key={instrument.symbol}
                className={cn(
                  "flex min-w-0 flex-col gap-1.5 bg-surface/40 p-2.5 transition-colors",
                  selected && "bg-panel/50",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelect(row)}
                    className="num truncate text-left text-[11px] font-medium text-foreground transition-colors hover:text-accent"
                  >
                    {t("workbench.hypothesis.item", {
                      index: index + 1,
                      symbol: instrument.symbol,
                    })}
                  </button>
                  <LevelBadge level={row.level} />
                </div>
                <p className="text-[10px] leading-relaxed text-muted">{body}</p>
                <div className="flex flex-wrap gap-1 text-[9px] text-faint">
                  <span className="rounded border border-border/60 px-1 py-0.5">
                    {t("workbench.evidence.activity", {
                      multiple: row.turnoverMultiple.toFixed(1),
                    })}
                  </span>
                  <span className="rounded border border-border/60 px-1 py-0.5">
                    {t("workbench.limit.proxy")}
                  </span>
                  <span className="rounded border border-border/60 px-1 py-0.5">
                    {t("workbench.limit.sample")}
                  </span>
                </div>
                <div className="mt-auto flex items-center gap-1.5 pt-1">
                  <Link
                    href={`/validation?symbol=${symbol}`}
                    className={cn(
                      buttonVariants({ variant: "outline", size: "sm" }),
                      "h-6 gap-1 px-2 text-[10px]",
                    )}
                  >
                    <FlaskConical className="size-3" />
                    {t("workbench.hypothesis.validate")}
                  </Link>
                  <Link
                    href="/agent"
                    className={cn(
                      buttonVariants({ variant: "ghost", size: "sm" }),
                      "h-6 gap-1 px-2 text-[10px]",
                    )}
                  >
                    {t("workbench.hypothesis.ask")}
                    <ArrowUpRight className="size-3" />
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
