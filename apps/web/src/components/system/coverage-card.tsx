"use client";

import { Badge, Card, CardHeader, CardTitle } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { fetchCoverage } from "@/lib/coverage";
import { useI18n } from "@/lib/i18n";

/**
 * 覆盖矩阵：行=资产类别，列=市场；数字是库内存量，底行是注册表的能力/端点覆盖。
 * gaps 里列出的资产类别既无标的也无接口，是基础设施下一步要补的洞。
 */
export function CoverageCard() {
  const { t, locale } = useI18n();
  const query = useQuery({ queryKey: ["data-coverage"], queryFn: fetchCoverage });
  const data = query.data;
  if (data === undefined) {
    return (
      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("coverage.title")}</CardTitle>
        </CardHeader>
        <div className="px-3 py-2 text-[10px] text-faint">
          {query.isError ? t("coverage.error") : t("coverage.loading")}
        </div>
      </Card>
    );
  }

  const assetLabel = (id: string): string => {
    const asset = data.assets.find((candidate) => candidate.id === id);
    return locale === "zh" ? (asset?.zh ?? id) : (asset?.en ?? id);
  };

  return (
    <Card>
      <CardHeader className="items-center">
        <CardTitle>{t("coverage.title")}</CardTitle>
        <div className="flex flex-wrap items-center gap-1 text-[9px] text-faint">
          {data.gaps.length === 0 ? (
            <span>{t("coverage.noGaps")}</span>
          ) : (
            <>
              <span>{t("coverage.gaps")}</span>
              {data.gaps.map((gap) => (
                <Badge key={gap} variant="outline" className="text-warning">
                  {assetLabel(gap)}
                </Badge>
              ))}
            </>
          )}
        </div>
      </CardHeader>
      <div className="overflow-x-auto px-1 pb-1">
        <table className="w-full text-[10px]">
          <thead>
            <tr className="text-faint">
              <th className="px-2 py-1 text-left font-normal">{t("coverage.asset")}</th>
              {data.markets.map((market) => (
                <th key={market.id} className="px-2 py-1 text-right font-normal">
                  {locale === "zh" ? market.zh : market.en}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.assets.map((asset) => (
              <tr key={asset.id} className="border-t border-border/50">
                <td className="px-2 py-0.5 text-muted">{locale === "zh" ? asset.zh : asset.en}</td>
                {data.markets.map((market) => {
                  const count =
                    data.matrix.find((row) => row.market === market.id)?.counts[asset.id] ?? 0;
                  return (
                    <td key={market.id} className="num px-2 py-0.5 text-right">
                      {count === 0 ? <span className="text-faint">–</span> : count}
                    </td>
                  );
                })}
              </tr>
            ))}
            <tr className="border-t border-border/60 text-faint">
              <td className="px-2 py-0.5">{t("coverage.registry")}</td>
              {data.markets.map((market) => {
                const entry = data.registry[market.id];
                return (
                  <td key={market.id} className="num px-2 py-0.5 text-right">
                    {entry === undefined ? "–" : `${entry.capabilities}/${entry.endpoints}`}
                  </td>
                );
              })}
            </tr>
          </tbody>
        </table>
      </div>
    </Card>
  );
}
