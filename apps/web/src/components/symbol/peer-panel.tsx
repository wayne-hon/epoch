"use client";

import { formatPercent } from "@epoch/core";
import { useI18n } from "@/lib/i18n";
import type { IndustryPosition } from "./peer-model";
import { PanelChip, SymbolPanel } from "./symbol-panel";
import { quoteToneClass } from "./tone";

/**
 * Industry positioning card (left column), built from `/market/map`.
 *
 * Shows where the symbol sits by market cap inside its Shenwan industry, the
 * group's weighted change and its leader. When the symbol is outside the painted
 * top 300 the card says so; it never fabricates a rank. The footer names the
 * source and the "not an official index constituent" caveat.
 */
export function PeerPanel({
  state,
  position,
}: {
  state: "loading" | "ok" | "unavailable";
  position: IndustryPosition | null;
}) {
  const { t } = useI18n();

  return (
    <SymbolPanel
      title={t("sym.peer.title")}
      badge={
        state === "unavailable" ? (
          <PanelChip tone="warning">{t("symbol.quote.unavailable")}</PanelChip>
        ) : null
      }
      bodyClassName="px-1.5 py-1"
    >
      {state === "loading" ? (
        <div className="h-10 animate-pulse rounded-sm bg-panel/30" />
      ) : state === "ok" && position ? (
        <dl>
          <Row label={t("symbol.profile.sector")} value={position.industry} />
          <Row
            label={t("sym.peer.rank", { rank: position.rank, total: position.total })}
            value={formatPercent(position.changePercent)}
            tone={position.changePercent}
          />
          <Row
            label={t("sym.peer.groupChange")}
            value={formatPercent(position.groupChange)}
            tone={position.groupChange}
          />
          {position.leader ? (
            <Row
              label={t("sym.peer.leader", { name: position.leader.name })}
              value={formatPercent(position.leader.changePercent)}
              tone={position.leader.changePercent}
            />
          ) : null}
        </dl>
      ) : (
        <p className="text-[10px] leading-relaxed text-faint">
          {state === "unavailable" ? t("sym.peer.unavailable") : t("sym.peer.outside")}
        </p>
      )}
      <p className="mt-1 border-t border-border/40 pt-1 text-[9px] leading-relaxed text-faint">
        {t("sym.peer.note")}
      </p>
    </SymbolPanel>
  );
}

function Row({ label, value, tone }: { label: string; value: string; tone?: number }) {
  return (
    <div className="flex h-[20px] items-center justify-between gap-1">
      <dt className="min-w-0 truncate text-[10px] text-faint">{label}</dt>
      <dd
        className={`num shrink-0 text-[10px] ${tone === undefined ? "text-muted" : quoteToneClass(tone)}`}
      >
        {value}
      </dd>
    </div>
  );
}
