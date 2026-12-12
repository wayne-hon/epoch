"use client";

import { cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { marketLabelKey, useI18n } from "@/lib/i18n";
import { marketsQuery } from "@/lib/queries";

export function MarketTabs({
  value,
  onChange,
  className,
}: {
  value: string;
  onChange: (market: string) => void;
  className?: string;
}) {
  const { t } = useI18n();
  const { data } = useQuery(marketsQuery);
  const markets = data?.markets ?? [];

  if (markets.length === 0) return null;

  return (
    <div
      className={cn(
        "inline-flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-surface/50 p-1",
        className,
      )}
      role="tablist"
      aria-label={t("market.label")}
    >
      {markets.map((market) => {
        const active = market.id === value;
        return (
          <button
            key={market.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(market.id)}
            className={cn(
              "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors",
              active ? "bg-panel text-foreground shadow-sm" : "text-muted hover:text-foreground",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                market.session.status === "open"
                  ? "bg-up"
                  : market.session.status === "pre"
                    ? "bg-accent"
                    : "bg-faint",
              )}
            />
            {t(marketLabelKey(market.id))}
            <span className="text-[9px] uppercase tracking-wide text-faint">{market.currency}</span>
          </button>
        );
      })}
    </div>
  );
}
