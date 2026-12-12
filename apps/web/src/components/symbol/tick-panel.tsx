"use client";

import { useI18n } from "@/lib/i18n";
import { PanelChip, SymbolPanel } from "./symbol-panel";

/**
 * Tick-trade block (逐笔成交) — an explicit placeholder, not fake data.
 *
 * The vendor does expose a tick endpoint, but it is not wired into this layer
 * yet. Rather than printing an estimated tape, the panel states that the feed is
 * missing, so the page keeps an entry point without ever showing invented prints.
 */
export function TickPanel() {
  const { t } = useI18n();
  return (
    <SymbolPanel
      title={t("sym.tick.title")}
      badge={<PanelChip tone="warning">{t("sym.tick.badge")}</PanelChip>}
      bodyClassName="px-1.5 py-1"
    >
      <p className="text-[10px] text-muted">{t("sym.tick.unavailable")}</p>
      <p className="mt-0.5 break-words text-[9px] leading-relaxed text-faint">
        {t("sym.tick.note")}
      </p>
    </SymbolPanel>
  );
}
