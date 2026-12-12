"use client";

import { Badge } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import type { AgentUsageReport } from "@/lib/queries";
import { formatTokens, roleLabelKey, roleRows, sharePercent, usageBreakdown } from "./format";
import { UsageEmpty, UsagePanel, UsageUnavailable } from "./states";

/**
 * "By role" block: a compact table-as-list of token spend per role.
 *
 * Rendered as a list instead of a `<table>` so the 390px layout never needs a
 * horizontal scroll: each row is a name/counts line plus a measured/estimated
 * bar. `null` attribution is an explicit 暂不可用 block, an empty object is an
 * empty state — the two are different answers and must not be conflated.
 */
export function RolePanel({ report }: { report: AgentUsageReport }) {
  const { t } = useI18n();
  const rows = roleRows(report);
  const breakdown = usageBreakdown(report);

  return (
    <UsagePanel
      title={t("usage.roles.title")}
      subtitle={t("usage.roles.subtitle")}
      aside={
        rows && rows.length > 0 ? (
          <Badge variant="outline" className="num">
            {t("usage.roles.count", { count: rows.length })}
          </Badge>
        ) : null
      }
    >
      {rows === null ? (
        <UsageUnavailable
          title={t("usage.roles.unavailable.title")}
          body={t("usage.roles.unavailable.body")}
        />
      ) : rows.length === 0 ? (
        <UsageEmpty title={t("usage.roles.empty.title")} body={t("usage.roles.empty.body")} />
      ) : (
        <ul className="divide-y divide-border/60">
          {rows.map((row) => {
            const labelKey = roleLabelKey(row.role);
            const label = labelKey ? t(labelKey) : row.role || t("usage.roles.unknown");
            const measured = row.real + row.estimated;
            const realShare = measured > 0 ? row.real / measured : 0;
            const estimatedShare = measured > 0 ? row.estimated / measured : 0;

            return (
              <li key={row.role} className="min-w-0 px-4 py-3 sm:px-5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <span
                    className="min-w-0 truncate text-xs font-medium text-foreground"
                    title={row.role || label}
                  >
                    {label}
                  </span>
                  <div className="flex shrink-0 items-center gap-3 text-[10px] text-muted">
                    <span className="num" title={t("usage.roles.columns.tokens")}>
                      {formatTokens(row.tokens)}
                    </span>
                    <span className="num" title={t("usage.roles.columns.calls")}>
                      {t("usage.roles.calls", { count: row.calls })}
                    </span>
                    <span className="num text-faint" title={t("usage.roles.columns.share")}>
                      {t("usage.roles.estimatedShare", {
                        percent: sharePercent(row.estimatedShare),
                      })}
                    </span>
                  </div>
                </div>

                <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-panel/70">
                  <div
                    className="bg-up"
                    style={{ width: `${realShare * 100}%` }}
                    aria-hidden="true"
                  />
                  <div
                    className="bg-warning"
                    style={{ width: `${estimatedShare * 100}%` }}
                    aria-hidden="true"
                  />
                </div>

                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-faint">
                  <span className="num">
                    {t("usage.roles.columns.real")} {formatTokens(row.real)}
                  </span>
                  <span className="num">
                    {t("usage.roles.columns.estimated")} {formatTokens(row.estimated)}
                  </span>
                  <span className="num">
                    {t("usage.roles.tokenShare", { percent: sharePercent(row.tokenShare) })}
                  </span>
                </div>
              </li>
            );
          })}
          <li className="px-4 py-2 text-[10px] leading-relaxed text-faint sm:px-5">
            {t("usage.roles.totalHint", { total: formatTokens(breakdown.total) })}
          </li>
        </ul>
      )}
    </UsagePanel>
  );
}
