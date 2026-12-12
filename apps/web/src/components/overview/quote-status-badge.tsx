"use client";

import { cn } from "@epoch/ui";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { formatQuoteClock, type IndexBadgeState, type IndexQuoteTone } from "./live-indices";

const TONE_CLASS: Record<IndexQuoteTone, { dot: string; text: string }> = {
  live: { dot: "bg-up", text: "text-up" },
  delayed: { dot: "bg-warning", text: "text-warning" },
  cached: { dot: "bg-faint", text: "text-faint" },
  closed: { dot: "bg-faint", text: "text-faint" },
};

const TONE_KEY: Record<IndexQuoteTone, TranslationKey> = {
  live: "live.live",
  delayed: "live.delayed",
  cached: "live.cached",
  closed: "live.closed",
};

/**
 * `最后更新` / `最后收盘` wording: a closed market shows when the last print
 * happened, never the request clock.
 */
const TIME_KEY: Record<IndexQuoteTone, TranslationKey> = {
  live: "live.updated",
  delayed: "live.updated",
  cached: "live.updated",
  closed: "live.lastClose",
};

/**
 * Status badge for the index strip: ● realtime / ● delayed / ● cached / ● closed.
 *
 * Unlike the generic `LiveBadge` (which only knows live/delayed/closed), this
 * one also renders the grey 「缓存」 state: the strip may be showing an overview
 * snapshot because the realtime index feed is not deployed or dropped symbols,
 * and a cached row must not borrow the green dot.
 *
 * The time shown is the market's print instant (`time`), formatted as
 * `HH:mm:ss`; a clock-only/offset-less instant falls back to the locale
 * formatter. `showTime` lets dense cards keep just the tone label.
 */
export function QuoteStatusBadge({
  badge,
  time,
  showTime = true,
  className,
}: {
  badge: IndexBadgeState;
  /** Raw print instant (`ISO-8601` or `HH:MM:SS`) of the region. */
  time?: string | null;
  showTime?: boolean;
  className?: string;
}) {
  const { t, formatDate } = useI18n();
  const style = TONE_CLASS[badge.tone];
  const clock =
    formatQuoteClock(time) ??
    (time ? formatDate(time, { dateStyle: undefined, timeStyle: "medium" }) : null);

  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1 align-middle text-[10px]", className)}
      role="status"
      aria-label={t("live.label")}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", style.dot)} aria-hidden />
      <span className={cn("shrink-0 font-medium", style.text)}>{t(TONE_KEY[badge.tone])}</span>
      {showTime && clock ? (
        <span className="num min-w-0 truncate text-faint">
          {t(TIME_KEY[badge.tone], { time: clock })}
        </span>
      ) : null}
    </span>
  );
}
