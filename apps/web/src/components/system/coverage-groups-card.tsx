"use client";

import { Badge, Card, CardHeader, CardTitle } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { fetchCoverage } from "@/lib/coverage";
import { useI18n } from "@/lib/i18n";

/** 数据源页的「按市场 / 资产」注册视角：每个组合下有哪些端点、供应商与 tier。 */
export function CoverageGroupsCard() {
  const { t, locale } = useI18n();
  const query = useQuery({ queryKey: ["data-coverage"], queryFn: fetchCoverage });
  const groups = query.data?.endpointGroups;
  if (groups === undefined) return null;
  if (groups.length === 0) {
    return (
      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("coverage.groupsTitle")}</CardTitle>
        </CardHeader>
        <div className="px-3 py-2 text-[10px] text-faint">{t("coverage.groupsEmpty")}</div>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="items-center">
        <CardTitle>{t("coverage.groupsTitle")}</CardTitle>
        <span className="text-[9px] text-faint">{t("coverage.groupsHint")}</span>
      </CardHeader>
      <div className="grid gap-1.5 p-2 md:grid-cols-2 xl:grid-cols-3">
        {groups.map((group) => (
          <div
            key={`${group.market}:${group.asset}`}
            className="rounded border border-border/60 p-1.5"
          >
            <div className="flex items-baseline justify-between text-[10px]">
              <span className="font-medium text-foreground">
                {t(`coverage.market.${group.market}` as never)} /{" "}
                {t(`coverage.asset.${group.asset}` as never)}
              </span>
              <span className="num text-[9px] text-faint">{group.endpoints.length}</span>
            </div>
            <ul className="mt-1 space-y-0.5">
              {group.endpoints.map((endpoint) => (
                <li
                  key={endpoint.id}
                  className="flex items-baseline justify-between gap-2 text-[9px]"
                >
                  <span className="min-w-0 truncate text-muted" title={endpoint.title}>
                    {locale === "zh" ? endpoint.id : endpoint.capability}
                  </span>
                  <span className="flex shrink-0 items-center gap-1 text-faint">
                    {endpoint.vendor}
                    <Badge variant="outline" className="px-1 py-0 text-[8px]">
                      {endpoint.tier}
                    </Badge>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Card>
  );
}
