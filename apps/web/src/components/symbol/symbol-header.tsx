"use client";

import type { InstrumentDetail } from "@epoch/core";
import { formatPercent, formatPrice, formatSigned } from "@epoch/core";
import { Badge, buttonVariants, cn, Skeleton } from "@epoch/ui";
import { Bot, FlaskConical, LineChart as LineChartIcon } from "lucide-react";
import Link from "next/link";
import { LiveBadge } from "@/components/ui/live-badge";
import { assetClassLabelKey, marketLabelKey, useI18n } from "@/lib/i18n";
import { quoteToneClass } from "./tone";

export interface HeaderQuote {
  price: number;
  change: number;
  changePercent: number;
  /** Freshest instant we have for the price (ISO or epoch ms). */
  updatedAt: string | number;
  /** `true` when the price came from the live quote feed. */
  live: boolean;
}

/**
 * 同花顺式行情头：名称、代码、交易所/市场/资产徽标，大字最新价与数据时间，
 * 以及「去验证 / 问 Agent / 去研究」三个动作。
 *
 * The header still renders while the detail request is in flight (skeleton
 * name/badges), so the page never collapses to a blank screen.
 */
export function SymbolHeader({
  symbol,
  detail,
  quote,
  identity,
}: {
  symbol: string;
  detail?: InstrumentDetail;
  quote?: HeaderQuote;
  /** Name/exchange for an ad-hoc (not-in-store) symbol; used when `detail` is absent. */
  identity?: { name: string; exchange: string };
}) {
  const { t, formatDate } = useI18n();
  const currency = detail?.currency ?? "CNY";
  const encoded = encodeURIComponent(symbol);

  return (
    <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 items-center gap-2">
        <div className="grid size-9 shrink-0 place-items-center rounded-md border border-border/80 bg-panel/60 font-mono text-xs text-foreground">
          {symbol.slice(0, 2)}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            {(detail ?? identity) ? (
              <h1 className="max-w-full truncate text-lg font-semibold tracking-tight text-foreground">
                {detail?.name ?? identity?.name}
              </h1>
            ) : (
              <Skeleton className="h-6 w-32" />
            )}
            <span className="num shrink-0 text-xs text-muted">{symbol}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {detail ? (
              <>
                <Badge variant="outline">{detail.exchange}</Badge>
                <Badge variant="neutral">{t(marketLabelKey(detail.market))}</Badge>
                <Badge variant="neutral">{t(assetClassLabelKey(detail.assetClass))}</Badge>
                {detail.board ? (
                  <span className="text-[10px] text-faint">{detail.board}</span>
                ) : null}
                {detail.sector ? (
                  <span className="text-[10px] text-faint">· {detail.sector}</span>
                ) : null}
              </>
            ) : (
              <Skeleton className="h-4 w-40" />
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-1.5 sm:items-end">
        {quote ? (
          <>
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="num text-2xl font-medium tracking-tight text-foreground">
                {formatPrice(quote.price, currency)}
              </span>
              {quote.live ? (
                <LiveBadge
                  market={detail?.market ?? "cn"}
                  asOf={quote.updatedAt}
                  showTime={false}
                />
              ) : (
                <Badge variant="outline">{t("symbol.quote.local")}</Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm">
              <span className={cn("num", quoteToneClass(quote.changePercent))}>
                {formatPercent(quote.changePercent)}
              </span>
              <span className={cn("num text-xs", quoteToneClass(quote.change))}>
                {formatSigned(quote.change)}
              </span>
              <span className="text-[10px] text-faint">
                {t("symbol.asOf", { time: formatDate(quote.updatedAt) })}
              </span>
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-1.5 sm:items-end">
            <Skeleton className="h-7 w-36" />
            <Skeleton className="h-3.5 w-48" />
          </div>
        )}

        <div className="flex flex-wrap gap-1.5">
          <Link
            href={`/validation?symbol=${encoded}`}
            className={cn(buttonVariants({ variant: "accent", size: "sm" }))}
          >
            <FlaskConical className="size-3.5" /> {t("symbol.actions.validate")}
          </Link>
          <Link
            href={`/agent?symbol=${encoded}`}
            className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
          >
            <Bot className="size-3.5" /> {t("symbol.actions.agent")}
          </Link>
          <Link
            href={`/research?symbol=${encoded}`}
            className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
          >
            <LineChartIcon className="size-3.5" /> {t("symbol.actions.research")}
          </Link>
        </div>
      </div>
    </header>
  );
}
