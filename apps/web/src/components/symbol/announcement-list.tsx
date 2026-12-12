"use client";

import { ArrowUpRight, BellOff } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { SymbolPanel } from "./symbol-panel";

export interface AnnouncementItem {
  title: string;
  publishedAt: string;
  url?: string | null;
}

/**
 * Latest announcements (at most 5, linked to the original filing).
 *
 * 「不可用」 is an explicit third state: an endpoint that is not ready or a vendor
 * id that cannot be derived renders an explanation instead of an empty list, so
 * the page never implies the company disclosed nothing.
 */
export function AnnouncementList({
  state,
  items,
}: {
  state: "loading" | "ok" | "unavailable";
  items: AnnouncementItem[];
}) {
  const { t, formatDate } = useI18n();
  const visible = items.slice(0, 5);

  return (
    <SymbolPanel
      title={t("symbol.announcements.title")}
      bodyClassName=""
      badge={
        state === "ok" && visible.length > 0 ? (
          <span className="num text-[9px] text-faint">{visible.length}</span>
        ) : null
      }
    >
      {state === "loading" ? (
        <div className="space-y-1 px-1.5 py-1">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="h-4 animate-pulse rounded-sm bg-panel/30" />
          ))}
        </div>
      ) : state === "unavailable" ? (
        <div className="flex items-start gap-1.5 px-1.5 py-2">
          <BellOff className="mt-0.5 size-3 shrink-0 text-faint" />
          <div className="min-w-0">
            <p className="text-[10px] text-muted">{t("symbol.announcements.unavailable")}</p>
            <p className="mt-0.5 break-words text-[9px] leading-relaxed text-faint">
              {t("symbol.announcements.unavailableNote")}
            </p>
          </div>
        </div>
      ) : visible.length === 0 ? (
        <p className="px-1.5 py-2 text-[10px] text-faint">{t("symbol.announcements.empty")}</p>
      ) : (
        <ul className="divide-y divide-border/40">
          {visible.map((item, index) => {
            const meta = (
              <>
                <span className="line-clamp-2 min-w-0 break-words text-[10px] leading-snug text-foreground">
                  {item.title}
                </span>
                <span className="num mt-0.5 flex items-center gap-1 text-[9px] text-faint">
                  {publishedAtText(item.publishedAt, formatDate)}
                  {item.url ? <span>· {t("symbol.announcements.view")}</span> : null}
                </span>
              </>
            );
            return (
              <li key={`${item.publishedAt}-${index}`}>
                {item.url ? (
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="group flex items-start justify-between gap-1.5 px-1.5 py-1 transition-colors hover:bg-panel/40"
                  >
                    <span className="block min-w-0">{meta}</span>
                    <ArrowUpRight className="mt-0.5 size-3 shrink-0 text-faint transition-colors group-hover:text-foreground" />
                  </a>
                ) : (
                  <div className="block px-1.5 py-1">{meta}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SymbolPanel>
  );
}

/**
 * Announcement dates are disclosure *dates* (no clock), so render them
 * date-only instead of implying a midnight publish time. Vendor strings are not
 * guaranteed to be ISO; show the raw text rather than letting `Intl` throw.
 */
function publishedAtText(
  value: string,
  formatDate: (input: string | number | Date, options?: Intl.DateTimeFormatOptions) => string,
) {
  const normalized = value.includes(" ") ? value.replace(" ", "T") : value;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime())
    ? value
    : formatDate(parsed, { dateStyle: "medium", timeStyle: undefined });
}
