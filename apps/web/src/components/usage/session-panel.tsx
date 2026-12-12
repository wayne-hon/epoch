"use client";

import { Badge, cn } from "@epoch/ui";
import { ChevronDown, ExternalLink } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { AgentUsageReport } from "@/lib/queries";
import { compactTokens, estimateKey, estimateTone, formatTokens, parseTimestamp } from "./format";
import { UsageEmpty, UsagePanel } from "./states";

/**
 * "By session" block: newest sessions with their spend, an explicit
 * measured/estimated badge and an expandable detail row.
 *
 * The detail row is where the session id and the jump to `/agent` live; doing it
 * inline keeps the table readable on a phone (the table itself scrolls inside
 * its card, never the document).
 */
export function SessionPanel({ report }: { report: AgentUsageReport }) {
  const { t, formatDate } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const sessions = report.sessions;

  return (
    <UsagePanel
      title={t("usage.sessions.title")}
      subtitle={t("usage.sessions.subtitle", { count: sessions.length })}
      aside={
        sessions.length > 0 ? (
          <Badge variant="outline" className="num">
            {t("usage.sessions.count", { count: sessions.length })}
          </Badge>
        ) : null
      }
    >
      {sessions.length === 0 ? (
        <UsageEmpty title={t("usage.sessions.empty.title")} body={t("usage.sessions.empty.body")} />
      ) : (
        <div className="overflow-x-auto">
          <table
            className="w-full min-w-[34rem] text-left text-xs"
            aria-label={t("usage.sessions.title")}
          >
            <thead>
              <tr className="text-[10px] uppercase tracking-[0.14em] text-faint">
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.sessions.columns.session")}
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium sm:px-4">
                  {t("usage.sessions.columns.used")}
                </th>
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.sessions.columns.estimated")}
                </th>
                <th scope="col" className="px-3 py-2 font-medium sm:px-4">
                  {t("usage.sessions.columns.updatedAt")}
                </th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((session) => {
                const open = expandedId === session.id;
                const updatedAt = parseTimestamp(session.updatedAt);
                return (
                  <Fragment key={session.id}>
                    <tr className="border-t border-border/60 align-top">
                      <td className="px-3 py-2.5 sm:px-4">
                        <div className="flex items-start gap-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedId(open ? null : session.id)}
                            aria-expanded={open}
                            aria-label={
                              open ? t("usage.sessions.collapse") : t("usage.sessions.expand")
                            }
                            className="mt-0.5 shrink-0 rounded text-faint transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                          >
                            <ChevronDown
                              className={cn("size-3.5 transition-transform", open && "rotate-180")}
                            />
                          </button>
                          <div className="min-w-0">
                            <p
                              className="truncate text-[11px] text-foreground"
                              title={session.title}
                            >
                              {session.title}
                            </p>
                            <p
                              className="num mt-0.5 truncate text-[9px] text-faint"
                              title={session.model}
                            >
                              {session.model}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td
                        className="num whitespace-nowrap px-3 py-2.5 text-right text-[11px] text-foreground sm:px-4"
                        title={`${formatTokens(session.used)} tokens`}
                      >
                        {compactTokens(session.used)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 sm:px-4">
                        <Badge variant={estimateTone(session.estimated)}>
                          {t(estimateKey(session.estimated))}
                        </Badge>
                      </td>
                      <td className="num whitespace-nowrap px-3 py-2.5 text-[10px] text-muted sm:px-4">
                        {updatedAt === null ? session.updatedAt || "—" : formatDate(updatedAt)}
                      </td>
                    </tr>
                    {open ? (
                      <tr className="border-t border-border/40 bg-panel/20">
                        <td colSpan={4} className="px-3 py-2 sm:px-4">
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-faint">
                            <span className="num min-w-0 break-all">
                              {t("usage.sessions.id")}: {session.id}
                            </span>
                            <Link
                              href="/agent"
                              className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline"
                            >
                              {t("usage.sessions.open")}
                              <ExternalLink className="size-3" aria-hidden />
                            </Link>
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </UsagePanel>
  );
}
