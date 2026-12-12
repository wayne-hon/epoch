"use client";

import { Badge } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import type { AgentUsageReport } from "@/lib/queries";
import { estimateKey, estimateTone, formatTokens, parseTimestamp, recentEvents } from "./format";
import { UsageEmpty, UsagePanel, UsageUnavailable } from "./states";

/** Newest calls rendered at most; the subtitle states the cap explicitly. */
const EVENT_LIMIT = 20;

/**
 * "Recent events" block: the last model calls with role, model, tokens and
 * time. `events: null` (API extension not deployed) renders 暂不可用; an empty
 * array is a real empty state — the two must stay distinguishable.
 */
export function EventPanel({ report }: { report: AgentUsageReport }) {
  const { t, formatDate } = useI18n();
  const events = recentEvents(report.events, EVENT_LIMIT);

  return (
    <UsagePanel
      title={t("usage.events.title")}
      subtitle={
        report.events === null
          ? undefined
          : t("usage.events.subtitle", { count: Math.min(events.length, EVENT_LIMIT) })
      }
      aside={
        report.events !== null && events.length > 0 ? (
          <Badge variant="outline" className="num">
            {t("usage.events.count", { count: events.length })}
          </Badge>
        ) : null
      }
    >
      {report.events === null ? (
        <UsageUnavailable
          title={t("usage.events.unavailable.title")}
          body={t("usage.events.unavailable.body")}
        />
      ) : events.length === 0 ? (
        <UsageEmpty title={t("usage.events.empty.title")} body={t("usage.events.empty.body")} />
      ) : (
        <div className="overflow-x-auto">
          <table
            className="w-full min-w-[32rem] text-left text-xs"
            aria-label={t("usage.events.title")}
          >
            <thead>
              <tr className="text-[10px] uppercase tracking-[0.14em] text-faint">
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.events.columns.role")}
                </th>
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.events.columns.model")}
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium sm:px-4">
                  {t("usage.events.columns.tokens")}
                </th>
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.events.columns.estimated")}
                </th>
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.events.columns.createdAt")}
                </th>
              </tr>
            </thead>
            <tbody>
              {events.map((event, index) => {
                const createdAt = parseTimestamp(event.createdAt);
                return (
                  // Events carry no id in the wire contract; the timestamp plus
                  // the row position is stable enough for a 20-row audit list.
                  <tr
                    key={`${event.createdAt}-${event.role}-${index}`}
                    className="border-t border-border/60"
                  >
                    <td className="whitespace-nowrap px-3 py-2 text-[11px] text-foreground sm:px-4">
                      {event.role || t("usage.roles.unknown")}
                    </td>
                    <td className="px-3 py-2 sm:px-4">
                      <span
                        className="num block max-w-[12rem] truncate text-[10px] text-muted"
                        title={event.model}
                      >
                        {event.model || "—"}
                      </span>
                    </td>
                    <td className="num whitespace-nowrap px-3 py-2 text-right text-[11px] text-foreground sm:px-4">
                      {formatTokens(event.tokens)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 sm:px-4">
                      <Badge variant={estimateTone(event.estimated)}>
                        {t(estimateKey(event.estimated))}
                      </Badge>
                    </td>
                    <td className="num whitespace-nowrap px-3 py-2 text-[10px] text-muted sm:px-4">
                      {createdAt === null ? event.createdAt || "—" : formatDate(createdAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </UsagePanel>
  );
}
