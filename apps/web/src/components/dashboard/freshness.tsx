"use client";

import { cn } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import { DESK_SOURCE_LABEL_KEY, type DeskSource, isCachedSource, shortDate } from "./desk-model";

/**
 * Per-block freshness badge: `● 实时` for a live feed, `● 缓存 · 12-04` for a
 * cached snapshot (pools, board snapshot, overview), and nothing when the block
 * has no data at all.
 *
 * The date is taken from the source's own `asOf`/trading date, never from the
 * request clock, so a stale snapshot cannot borrow the current time.
 */
export function SourceBadge({
  source,
  asOf,
  cached: cachedOverride,
  className,
}: {
  source: DeskSource;
  asOf?: string | null;
  /** Overrides the source-derived tone (the treemap API reports live/cached). */
  cached?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  if (source === "none") return null;
  const cached = cachedOverride ?? isCachedSource(source);
  const date = shortDate(asOf);
  const label = cached ? (date ? t("live.cachedAt", { date }) : t("live.cached")) : t("live.live");
  return (
    <span
      role="status"
      title={t(DESK_SOURCE_LABEL_KEY[source])}
      className={cn("inline-flex items-center gap-1 text-[10px]", className)}
    >
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", cached ? "bg-faint" : "bg-up")}
      />
      <span className={cn("shrink-0 font-medium", cached ? "text-faint" : "text-up")}>{label}</span>
    </span>
  );
}
