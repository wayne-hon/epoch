"use client";

import { formatPrice } from "@epoch/core";
import { Badge, cn } from "@epoch/ui";
import Link from "next/link";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import type { MarketBoardRow, MarketBoardsSnapshot } from "@/lib/queries";
import { buildLadderGroups, groupShare, highestStreak, type LadderGroupKey } from "./helpers";
import { ChangeValue, StreakBadge } from "./primitives";
import { CockpitEmpty } from "./states";

interface RungMeta {
  labelKey: TranslationKey;
  bar: string;
}

/** Highest rung first so the ladder reads top-down; tone is a token, not a hex. */
const RUNGS: Record<LadderGroupKey, RungMeta> = {
  thirdPlus: { labelKey: "cockpit.ladder.thirdPlus", bar: "bg-down" },
  second: { labelKey: "cockpit.ladder.second", bar: "bg-warning" },
  first: { labelKey: "cockpit.ladder.first", bar: "bg-faint" },
};

/**
 * 连板天梯: streak buckets rendered as horizontal bars.
 *
 * The bar width is the bucket's share of the largest bucket, never a fabricated
 * percentage; each chip links to the instrument, so the ladder doubles as the
 * navigation surface for streak hunting.
 */
export function StreakLadder({ snapshot }: { snapshot: MarketBoardsSnapshot }) {
  const { t } = useI18n();
  const rows = snapshot.limitUp;
  const groups = buildLadderGroups(rows);
  const peak = highestStreak(rows);

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-border/80 bg-surface/40">
        <CockpitEmpty message={t("cockpit.ladder.empty")} />
      </div>
    );
  }

  return (
    <section className="space-y-3" aria-label={t("cockpit.ladder.aria", { count: rows.length })}>
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-foreground">{t("cockpit.ladder.title")}</h2>
          <p className="mt-0.5 text-[11px] text-muted">{t("cockpit.ladder.subtitle")}</p>
        </div>
        <Badge variant="accent">{t("cockpit.ladder.max", { count: peak.count })}</Badge>
      </header>

      {peak.row ? <PeakCard row={peak.row} /> : null}

      <div className="space-y-2">
        {groups.map((group) => {
          const rung = RUNGS[group.key];
          const share = groupShare(group.rows.length, groups);
          return (
            <section
              key={group.key}
              className="rounded-xl border border-border/80 bg-surface/40 px-3 py-2.5"
            >
              <div className="flex items-center gap-2">
                <h3 className="text-[11px] font-medium text-foreground">{t(rung.labelKey)}</h3>
                <Badge variant="outline" className="py-0 text-[10px] leading-4">
                  {t("cockpit.ladder.count", { count: group.rows.length })}
                </Badge>
              </div>

              {group.rows.length === 0 ? (
                <p className="mt-2 text-[10px] text-faint">{t("cockpit.limitUp.empty")}</p>
              ) : (
                <>
                  <div
                    className="mt-2 h-1 w-full overflow-hidden rounded-full bg-panel"
                    aria-hidden
                  >
                    <span
                      className={cn("block h-full rounded-full transition-[width]", rung.bar)}
                      style={{ width: `${Math.round(share * 100)}%` }}
                    />
                  </div>
                  <ul className="mt-2 flex flex-wrap gap-1.5">
                    {group.rows.map((row) => (
                      <li key={row.symbol}>
                        <StreakChip row={row} />
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}

function PeakCard({ row }: { row: MarketBoardRow }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-down/30 bg-down/5 px-3 py-2">
      <span className="eyebrow">{t("cockpit.ladder.highest")}</span>
      <span className="num text-sm font-medium text-foreground">
        {t("cockpit.ladder.max", { count: row.consecutive })}
      </span>
      <Link
        href={`/symbols/${encodeURIComponent(row.symbol)}`}
        className="flex min-w-0 items-center gap-2 text-[11px] transition-colors hover:text-foreground"
      >
        <span className="num shrink-0 font-medium text-foreground">{row.symbol}</span>
        <span className="min-w-0 truncate text-muted">{row.name}</span>
      </Link>
      <span className="ml-auto flex shrink-0 items-center gap-2">
        <span className="num text-[11px] text-muted">{formatPrice(row.price, "CNY")}</span>
        <ChangeValue changePct={row.changePct} className="text-[11px]" />
      </span>
    </div>
  );
}

function StreakChip({ row }: { row: MarketBoardRow }) {
  return (
    <Link
      href={`/symbols/${encodeURIComponent(row.symbol)}`}
      title={`${row.symbol} ${row.name}`}
      className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-panel/50 px-1.5 py-0.5 text-[10px] transition-colors hover:border-border-strong hover:text-foreground"
    >
      <span className="num font-medium text-foreground">{row.symbol}</span>
      <StreakBadge consecutive={row.consecutive} />
    </Link>
  );
}
