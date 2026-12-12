"use client";

import { cn } from "@epoch/ui";
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n";
import { type LiveBadgeTone, liveBadgeState, useMarketSession } from "@/lib/live";

const TONE_CLASS: Record<LiveBadgeTone, { dot: string; text: string }> = {
  live: { dot: "bg-up", text: "text-up" },
  delayed: { dot: "bg-warning", text: "text-warning" },
  closed: { dot: "bg-faint", text: "text-faint" },
};

const TONE_KEY = {
  live: "live.live",
  delayed: "live.delayed",
  closed: "live.closed",
} as const satisfies Record<LiveBadgeTone, TranslationKey>;

/**
 * ● 实时 / ● 数据延迟 / ● 已收盘 badge for every region that refreshes.
 *
 * The green dot means the exchange session is live *and* the payload is fresh
 * (≤60 s). Inside a live session an older `asOf` turns the badge into a warning
 * 「数据延迟」 with the last update time, and outside the session it turns grey
 * and says 「已收盘」 — a widget that has stopped polling must never look live.
 *
 * `asOf` accepts the freshest instant the region knows: the batch/overview
 * `asOf`, a profile quote timestamp, or TanStack Query's `dataUpdatedAt`.
 */
export function LiveBadge({
  market = "cn",
  asOf,
  showTime = true,
  className,
}: {
  market?: string;
  asOf?: string | number | Date | null;
  /** Show `更新 HH:MM:SS` when the badge is closed/delayed. */
  showTime?: boolean;
  className?: string;
}) {
  const { t, formatDate } = useI18n();
  const session = useMarketSession(market);
  if (!session) return null;

  const { tone, asOfMs } = liveBadgeState({ session, asOf });
  const style = TONE_CLASS[tone];
  const updatedAt =
    tone !== "live" && showTime && asOfMs !== null
      ? formatDate(asOfMs, { dateStyle: undefined, timeStyle: "medium" })
      : null;

  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1 align-middle text-[10px]", className)}
      role="status"
      aria-label={t("live.label")}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", style.dot)} aria-hidden />
      <span className={cn("shrink-0 font-medium", style.text)}>{t(TONE_KEY[tone])}</span>
      {updatedAt ? (
        <span className="num truncate text-faint">
          {t("live.lastUpdated", { time: updatedAt })}
        </span>
      ) : null}
    </span>
  );
}
