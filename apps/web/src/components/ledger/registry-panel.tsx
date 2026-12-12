"use client";

import { Button, Card, CardHeader, CardTitle, cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Copy, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { registryQuery } from "@/lib/queries";
import { formatTimestamp, hasNextPage, pageOffset, prettyJson, shortHash, shortId } from "./format";
import { LedgerEmpty, LedgerError, LedgerPager, LedgerSkeleton } from "./ledger-states";

/** Registry page size: dense enough to scan, small enough for a phone. */
const PAGE_SIZE = 25;

/**
 * 实验登记 tab.
 *
 * One row is one content-addressed run. The full 64-char `configHash` and the
 * `config` JSON stay reachable (copy button / `<details>`), because the clipped
 * cell is a label for scanning, not the evidence itself.
 */
export function RegistryPanel() {
  const { t, locale } = useI18n();
  const [page, setPage] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  const query = useQuery(registryQuery({ limit: PAGE_SIZE, offset: pageOffset(page, PAGE_SIZE) }));
  const entries = query.data?.entries ?? [];

  async function copyHash(hash: string) {
    try {
      await navigator.clipboard.writeText(hash);
      setCopied(hash);
      window.setTimeout(() => {
        setCopied((current) => (current === hash ? null : current));
      }, 1_600);
    } catch {
      // Clipboard is unavailable outside a secure context; the hash stays
      // selectable in the expanded row, so this is not a failure state.
    }
  }

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-center gap-2">
        <div className="min-w-0">
          <CardTitle>{t("ledger.registry.title")}</CardTitle>
          <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
            {t("ledger.registry.subtitle")}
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
            disabled={query.isFetching}
          >
            <RefreshCw className={cn("size-3.5", query.isFetching && "animate-spin")} />
          </Button>
        </div>
      </CardHeader>

      {query.isPending ? (
        <LedgerSkeleton rows={7} />
      ) : query.isError ? (
        <LedgerError
          title={t("ledger.registry.error")}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : entries.length === 0 ? (
        <LedgerEmpty
          title={t("ledger.registry.empty.title")}
          body={t("ledger.registry.empty.body")}
        />
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-sm" aria-label={t("ledger.registry.title")}>
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                  <th className="px-4 py-2.5 font-medium">{t("ledger.registry.columns.run")}</th>
                  <th className="px-4 py-2.5 font-medium">
                    {t("ledger.registry.columns.experiment")}
                  </th>
                  <th className="px-4 py-2.5 font-medium">{t("ledger.registry.columns.hash")}</th>
                  <th className="px-4 py-2.5 font-medium">
                    {t("ledger.registry.columns.dataAsOf")}
                  </th>
                  <th className="px-4 py-2.5 text-right font-medium">
                    {t("ledger.registry.columns.seed")}
                  </th>
                  <th className="px-4 py-2.5 font-medium">
                    {t("ledger.registry.columns.createdAt")}
                  </th>
                  <th className="px-4 py-2.5 font-medium">{t("ledger.registry.columns.config")}</th>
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
                        className="num block max-w-[12rem] truncate text-[11px] text-foreground"
                        title={entry.runId}
                      >
                        {entry.runId}
                      </span>
                      <span className="mt-0.5 block text-[9px] text-faint">
                        {t("ledger.registry.codeVersion", { version: entry.codeVersion })}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="space-y-0.5">
                        {entry.experimentId ? (
                          <Link
                            href="/research"
                            title={entry.experimentId}
                            aria-label={`${t("ledger.registry.openResearch")} ${entry.experimentId}`}
                            className="num block max-w-[9rem] truncate text-[11px] text-accent hover:underline"
                          >
                            {shortId(entry.experimentId)}
                          </Link>
                        ) : (
                          <span className="block text-[10px] text-faint">
                            {t("ledger.registry.noExperiment")}
                          </span>
                        )}
                        {entry.hypothesisId ? (
                          <Link
                            href="/team"
                            title={entry.hypothesisId}
                            aria-label={`${t("ledger.registry.openTeam")} ${entry.hypothesisId}`}
                            className="num block max-w-[9rem] truncate text-[11px] text-muted hover:text-accent hover:underline"
                          >
                            {shortId(entry.hypothesisId)}
                          </Link>
                        ) : (
                          <span className="block text-[10px] text-faint">
                            {t("ledger.registry.noHypothesis")}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-1">
                        <span
                          className="num block max-w-[7rem] truncate text-[11px] text-muted"
                          title={entry.configHash}
                        >
                          {shortHash(entry.configHash)}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={
                            copied === entry.configHash ? t("ledger.copied") : t("ledger.copyHash")
                          }
                          title={
                            copied === entry.configHash ? t("ledger.copied") : t("ledger.copyHash")
                          }
                          onClick={() => void copyHash(entry.configHash)}
                        >
                          {copied === entry.configHash ? (
                            <Check className="size-3 text-up" />
                          ) : (
                            <Copy className="size-3" />
                          )}
                        </Button>
                      </div>
                    </td>
                    <td className="num whitespace-nowrap px-4 py-2.5 text-[11px] text-muted">
                      {entry.dataAsOf}
                    </td>
                    <td className="num px-4 py-2.5 text-right text-[11px] text-muted">
                      {entry.seed}
                    </td>
                    <td className="num whitespace-nowrap px-4 py-2.5 text-[10px] text-muted">
                      {formatTimestamp(entry.createdAt, locale)}
                    </td>
                    <td className="px-4 py-2.5">
                      <details className="group">
                        <summary className="flex cursor-pointer list-none items-center gap-1 text-[10px] text-accent [&::-webkit-details-marker]:hidden">
                          <ChevronDown className="size-3" />
                          {t("ledger.registry.configSummary")}
                        </summary>
                        <pre className="mt-2 max-h-64 w-72 max-w-[70vw] overflow-auto rounded-md border border-border/60 bg-background/60 p-2 text-[10px] leading-relaxed text-muted">
                          {prettyJson(entry.config)}
                        </pre>
                      </details>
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
    </Card>
  );
}
