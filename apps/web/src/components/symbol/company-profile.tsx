"use client";

import type { InstrumentDetail } from "@epoch/core";
import { formatRatio } from "@/lib/format";
import { assetClassLabelKey, marketLabelKey, useI18n } from "@/lib/i18n";
import { SymbolPanel } from "./symbol-panel";

/**
 * Company profile block (left column): industry / listing board / market / asset
 * class / exchange / currency / lot size / price limit + description.
 *
 * Everything comes from `GET /api/v1/instruments/{symbol}`, which is independent
 * of the aggregated profile route, so this block still renders when the vendor
 * quote or announcement feeds are down (or not deployed yet). Rows are 20px tall
 * to match the indicator panel.
 */
export function CompanyProfile({ detail }: { detail: InstrumentDetail }) {
  const { t } = useI18n();
  const limit = detail.priceLimitPct;
  const limitText =
    limit == null
      ? t("symbol.company.priceLimitNone")
      : t("symbol.company.priceLimitValue", { value: formatRatio(limit, 0) });

  return (
    <SymbolPanel title={t("symbol.company.title")} bodyClassName="px-1.5 py-1">
      <p className="line-clamp-3 text-[10px] leading-relaxed text-muted">
        {detail.description ?? t("symbol.company.descriptionFallback")}
      </p>
      <dl className="mt-1 grid grid-cols-2 gap-x-2 border-t border-border/40 pt-1">
        <ProfileRow
          label={t("symbol.profile.sector")}
          value={detail.sector ?? t("symbol.stats.none")}
        />
        <ProfileRow
          label={t("symbol.company.board")}
          value={detail.board ?? t("symbol.stats.none")}
        />
        <ProfileRow label={t("symbol.company.market")} value={t(marketLabelKey(detail.market))} />
        <ProfileRow
          label={t("symbol.company.assetClass")}
          value={t(assetClassLabelKey(detail.assetClass))}
        />
        <ProfileRow label={t("symbol.profile.exchange")} value={detail.exchange} />
        <ProfileRow label={t("symbol.profile.currency")} value={detail.currency} />
        <ProfileRow
          label={t("symbol.company.lotSize")}
          value={t("symbol.company.lotSizeValue", { value: detail.lotSize })}
        />
        <ProfileRow label={t("symbol.company.priceLimit")} value={limitText} />
      </dl>
    </SymbolPanel>
  );
}

function ProfileRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex h-[20px] min-w-0 items-center justify-between gap-1">
      <dt className="min-w-0 shrink-0 text-[10px] text-faint">{label}</dt>
      <dd className="num min-w-0 truncate text-right text-[10px] text-muted" title={value}>
        {value}
      </dd>
    </div>
  );
}
