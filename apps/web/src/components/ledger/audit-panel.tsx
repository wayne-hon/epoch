"use client";

import { Badge, Button, Card, CardHeader, CardTitle, cn, Input, Label } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { auditLogQuery } from "@/lib/queries";
import {
  entityFilterParam,
  formatTimestamp,
  hasNextPage,
  pageOffset,
  prettyJson,
  shortId,
} from "./format";
import {
  LedgerEmpty,
  LedgerError,
  LedgerPager,
  LedgerSignInCard,
  LedgerSkeleton,
} from "./ledger-states";

const DEBOUNCE_MS = 300;
const PAGE_SIZE = 30;

/**
 * 审计日志 tab.
 *
 * The entity filter is debounced (300 ms) so typing does not hammer a
 * privileged endpoint. A 401 is rendered as a sign-in card, not an error: with
 * no auth provider (local/demo) the same endpoint answers 200, so the tab has
 * to survive both deployments without crashing the page.
 */
export function AuditPanel() {
  const { t, locale } = useI18n();
  const [rawFilter, setRawFilter] = useState("");
  const [entity, setEntity] = useState<string | undefined>(undefined);
  const [page, setPage] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setEntity(entityFilterParam(rawFilter));
      setPage(0);
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [rawFilter]);

  const query = useQuery(
    auditLogQuery({ entity, limit: PAGE_SIZE, offset: pageOffset(page, PAGE_SIZE) }),
  );
  const entries = query.data?.entries ?? [];
  const unauthorized = query.error instanceof ApiClientError && query.error.status === 401;

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-center gap-2">
        <div className="min-w-0">
          <CardTitle>{t("ledger.audit.title")}</CardTitle>
          <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
            {t("ledger.audit.subtitle")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[10px] text-faint">
            {t("ledger.count", { count: entries.length })}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("common.refresh")}
            onClick={() => void query.refetch()}
            disabled={query.isFetching || unauthorized}
          >
            <RefreshCw className={cn("size-3.5", query.isFetching && "animate-spin")} />
          </Button>
        </div>
      </CardHeader>

      {unauthorized ? (
        <LedgerSignInCard
          title={t("ledger.audit.signIn.title")}
          body={t("ledger.audit.signIn.body")}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2 border-b border-border/60 px-4 py-3">
            <div className="min-w-[13rem] flex-1 sm:max-w-xs">
              <Label htmlFor="ledger-audit-entity">{t("ledger.audit.filter.label")}</Label>
              <div className="relative">
                <Input
                  id="ledger-audit-entity"
                  value={rawFilter}
                  placeholder={t("ledger.audit.filter.placeholder")}
                  onChange={(event) => setRawFilter(event.target.value)}
                  className="pr-8"
                />
                {rawFilter ? (
                  <button
                    type="button"
                    aria-label={t("ledger.audit.filter.clear")}
                    onClick={() => setRawFilter("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-faint transition-colors hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            </div>
            <p className="pb-1 text-[10px] leading-relaxed text-faint">
              {t("ledger.audit.filter.hint")}
            </p>
          </div>

          {query.isPending ? (
            <LedgerSkeleton rows={8} />
          ) : query.isError ? (
            <LedgerError
              title={t("ledger.audit.error")}
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : entries.length === 0 ? (
            entity ? (
              <LedgerEmpty
                title={t("ledger.audit.noMatch.title")}
                body={t("ledger.audit.noMatch.body")}
              />
            ) : (
              <LedgerEmpty
                title={t("ledger.audit.empty.title")}
                body={t("ledger.audit.empty.body")}
              />
            )
          ) : (
            <>
              <div className="overflow-x-auto">
                <table
                  className="w-full min-w-[760px] text-sm"
                  aria-label={t("ledger.audit.title")}
                >
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                      <th className="px-4 py-2.5 font-medium">
                        {t("ledger.audit.columns.action")}
                      </th>
                      <th className="px-4 py-2.5 font-medium">
                        {t("ledger.audit.columns.entity")}
                      </th>
                      <th className="px-4 py-2.5 font-medium">{t("ledger.audit.columns.actor")}</th>
                      <th className="px-4 py-2.5 font-medium">
                        {t("ledger.audit.columns.createdAt")}
                      </th>
                      <th className="px-4 py-2.5 font-medium">
                        {t("ledger.audit.columns.payload")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((entry) => (
                      <tr
                        key={entry.id}
                        className="border-t border-border/60 align-top hover:bg-panel/20"
                      >
                        <td className="px-4 py-2.5">
                          <span
                            className="num block max-w-[13rem] truncate text-[11px] text-foreground"
                            title={entry.action}
                          >
                            {entry.action}
                          </span>
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className="block max-w-[10rem] truncate text-[11px] text-muted"
                            title={entry.entity}
                          >
                            {entry.entity}
                          </span>
                          {entry.entityId ? (
                            <span
                              className="num mt-0.5 block max-w-[9rem] truncate text-[9px] text-faint"
                              title={entry.entityId}
                            >
                              {shortId(entry.entityId, 12)}
                            </span>
                          ) : null}
                        </td>
                        <td className="px-4 py-2.5">
                          {entry.actorId ? (
                            <span
                              className="num block max-w-[8rem] truncate text-[10px] text-muted"
                              title={entry.actorId}
                            >
                              {shortId(entry.actorId, 10)}
                            </span>
                          ) : (
                            <Badge variant="outline">{t("ledger.audit.systemActor")}</Badge>
                          )}
                        </td>
                        <td className="num whitespace-nowrap px-4 py-2.5 text-[10px] text-muted">
                          {formatTimestamp(entry.createdAt, locale)}
                        </td>
                        <td className="px-4 py-2.5">
                          {entry.payload ? (
                            <details>
                              <summary className="flex cursor-pointer list-none items-center gap-1 text-[10px] text-accent [&::-webkit-details-marker]:hidden">
                                <ChevronDown className="size-3" />
                                {t("ledger.audit.payloadSummary")}
                              </summary>
                              {entry.requestId ? (
                                <p className="mt-1 max-w-[18rem] break-all text-[9px] text-faint">
                                  {t("ledger.audit.requestId", { id: entry.requestId })}
                                </p>
                              ) : null}
                              <pre className="mt-1 max-h-64 w-72 max-w-[70vw] overflow-auto rounded-md border border-border/60 bg-background/60 p-2 text-[10px] leading-relaxed text-muted">
                                {prettyJson(entry.payload)}
                              </pre>
                            </details>
                          ) : (
                            <span className="text-[10px] text-faint">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <LedgerPager
                page={page}
                limit={PAGE_SIZE}
                count={entries.length}
                hasNext={hasNextPage(entries.length, PAGE_SIZE)}
                onPrev={() => setPage((current) => Math.max(0, current - 1))}
                onNext={() => setPage((current) => current + 1)}
                disabled={query.isFetching}
              />
            </>
          )}
        </>
      )}
    </Card>
  );
}
