"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { fetchCoverage } from "@/lib/coverage";
import { useI18n } from "@/lib/i18n";

/**
 * 首页的「市场 × 资产」覆盖条：一眼看到 A股/美股/港股/加密/基金/期货的存量，
 * 点击进入市场页。只读 API、失败时静默隐藏，避免拖累首屏。
 */
export function AssetCoverageStrip() {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: ["data-coverage"],
    queryFn: fetchCoverage,
    staleTime: 60_000,
    retry: 1,
  });
  const matrix = query.data?.matrix;
  if (matrix === undefined) return null;

  const count = (market: string, asset: string): number =>
    matrix.find((row) => row.market === market)?.counts[asset] ?? 0;

  const chips = [
    { label: t("coverage.market.cn"), value: count("cn", "equity"), href: "/markets" },
    { label: t("coverage.market.us"), value: count("us", "equity"), href: "/markets" },
    { label: t("coverage.market.hk"), value: count("hk", "equity"), href: "/markets" },
    { label: t("coverage.market.crypto"), value: count("crypto", "crypto"), href: "/markets" },
    { label: t("assets.fund"), value: count("cn", "fund"), href: "/markets" },
    { label: t("assets.futures"), value: count("cn", "futures"), href: "/markets" },
  ];

  return (
    <nav
      aria-label={t("coverage.title")}
      className="hidden shrink-0 items-center gap-x-3 gap-y-0.5 overflow-x-auto px-1 text-[9px] text-faint lg:flex"
    >
      {chips.map((chip) => (
        <Link
          key={chip.label}
          href={chip.href}
          className="flex shrink-0 items-baseline gap-1 transition-colors hover:text-foreground"
        >
          <span>{chip.label}</span>
          <span className="num text-foreground/80">{chip.value.toLocaleString()}</span>
        </Link>
      ))}
      <Link href="/system/sources" className="ml-auto shrink-0 underline hover:text-foreground">
        {t("coverage.title")}
      </Link>
    </nav>
  );
}
