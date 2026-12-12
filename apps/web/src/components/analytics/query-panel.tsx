"use client";

import { Button, Input, Label } from "@epoch/ui";
import { Search } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { readAccounts } from "@/components/paper/registry";
import { useI18n } from "@/lib/i18n";
import type { PaperAccount } from "@/lib/queries";
import { BENCHMARK_OPTIONS, DAYS_OPTIONS, DEFAULT_BENCHMARK, DEFAULT_DAYS, isUuid } from "./format";
import { AnalyticsPanel } from "./states";

/** The query both reports are computed for. */
export interface AnalyticsQueryParams {
  accountId: string;
  benchmark: string;
  days: number;
}

/**
 * Account/benchmark/window form.
 *
 * The reports are account-scoped reads, so nothing is queried until a valid
 * UUID is committed. Remembered paper accounts (the same browser-local registry
 * the paper page writes) are offered as chips: the paper API has no "list
 * accounts" read, so this is a convenience over localStorage, re-validated by
 * `readAccounts` on every mount and by the API on every query.
 */
export function AnalyticsQueryPanel({
  initialAccountId,
  busy,
  onQuery,
}: {
  initialAccountId?: string;
  busy: boolean;
  onQuery: (params: AnalyticsQueryParams) => void;
}) {
  const { t } = useI18n();
  const [accountId, setAccountId] = useState(initialAccountId ?? "");
  const [benchmark, setBenchmark] = useState<string>(DEFAULT_BENCHMARK);
  const [days, setDays] = useState<number>(DEFAULT_DAYS);
  const [remembered, setRemembered] = useState<PaperAccount[]>([]);
  const [issue, setIssue] = useState<string | null>(null);

  // localStorage is not available during server rendering; hydrating after mount
  // keeps the first paint deterministic.
  useEffect(() => {
    setRemembered(readAccounts());
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = accountId.trim();
    if (!isUuid(trimmed)) {
      setIssue(t("analytics.form.accountInvalid"));
      return;
    }
    setIssue(null);
    onQuery({ accountId: trimmed, benchmark, days });
  }

  return (
    <AnalyticsPanel title={t("analytics.form.title")} subtitle={t("analytics.form.subtitle")}>
      <form onSubmit={submit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <Label htmlFor="analytics-account">{t("analytics.form.account")}</Label>
            <Input
              id="analytics-account"
              value={accountId}
              placeholder={t("analytics.form.accountPlaceholder")}
              onChange={(event) => {
                setAccountId(event.target.value);
                setIssue(null);
              }}
              aria-invalid={issue !== null}
            />
          </div>
          <div className="min-w-0">
            <Label htmlFor="analytics-benchmark">{t("analytics.form.benchmark")}</Label>
            <select
              id="analytics-benchmark"
              value={benchmark}
              onChange={(event) => setBenchmark(event.target.value)}
              className="h-9 w-full min-w-0 rounded-md border border-border bg-background/60 px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20"
            >
              {BENCHMARK_OPTIONS.map((symbol) => (
                <option key={symbol} value={symbol}>
                  {symbol}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0">
            <Label htmlFor="analytics-days">{t("analytics.form.days")}</Label>
            <select
              id="analytics-days"
              value={days}
              onChange={(event) => setDays(Number(event.target.value))}
              className="h-9 w-full min-w-0 rounded-md border border-border bg-background/60 px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20"
            >
              {DAYS_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {t("analytics.form.daysOption", { days: option })}
                </option>
              ))}
            </select>
          </div>
        </div>

        {issue ? (
          <p className="text-[10px] leading-relaxed text-down" role="alert">
            {issue}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="submit" variant="accent" size="sm" disabled={busy}>
            <Search className="size-3.5" />
            {busy ? t("analytics.form.querying") : t("analytics.form.submit")}
          </Button>
        </div>
      </form>

      <div className="mt-3 border-t border-border/50 pt-3">
        <h3 className="text-[9px] uppercase tracking-[0.12em] text-faint">
          {t("analytics.form.recent")}
        </h3>
        {remembered.length === 0 ? (
          <p className="mt-1 text-[10px] leading-relaxed text-faint">
            {t("analytics.form.recentEmpty")}
          </p>
        ) : (
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {remembered.map((account) => (
              <li key={account.id} className="min-w-0 max-w-full">
                <button
                  type="button"
                  onClick={() => {
                    setAccountId(account.id);
                    setIssue(null);
                  }}
                  title={`${account.name} · ${account.id}`}
                  className="flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-panel/20 px-2 py-1 text-left text-[10px] text-muted transition-colors hover:border-accent/40 hover:text-foreground"
                >
                  <span className="truncate">{account.name}</span>
                  <span className="num shrink-0 text-[9px] text-faint">
                    {account.id.slice(0, 8)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AnalyticsPanel>
  );
}
