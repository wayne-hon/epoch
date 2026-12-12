"use client";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  Input,
  Label,
} from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, RefreshCw } from "lucide-react";
import { type FormEvent, useState } from "react";
import { API_URL, ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { strategyGraveyardQuery, strategyStateQuery } from "@/lib/queries";
import {
  formatTimestamp,
  graveyardReasonKey,
  hasNextPage,
  type LedgerStrategyState,
  pageOffset,
  strategyStateKey,
  strategyStateTone,
} from "./format";
import { LedgerEmpty, LedgerError, LedgerPager, LedgerSkeleton } from "./ledger-states";

/** Graveyard page size; the table is sorted newest-first by the API. */
const GRAVEYARD_PAGE_SIZE = 30;

/** The ladder the API state machine walks before retirement. */
const LADDER: LedgerStrategyState[] = ["draft", "probation", "active", "weighted"];

/**
 * 策略状态 tab.
 *
 * Two independent surfaces: an explicit strategy lookup (state / version /
 * reason / updatedAt) and the graveyard list. Both have their own three states,
 * and neither is a write surface — transitions and burials stay in the API docs.
 */
export function StrategyPanel() {
  const { t, locale } = useI18n();
  const [input, setInput] = useState("");
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const [page, setPage] = useState(0);

  const lookup = useQuery(strategyStateQuery(submittedId));
  const graveyard = useQuery(
    strategyGraveyardQuery({
      limit: GRAVEYARD_PAGE_SIZE,
      offset: pageOffset(page, GRAVEYARD_PAGE_SIZE),
    }),
  );
  const burials = graveyard.data?.burials ?? [];
  const notFound = lookup.error instanceof ApiClientError && lookup.error.status === 404;
  const strategy = lookup.data?.strategy ?? null;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = input.trim();
    if (!id) return;
    if (id === submittedId) {
      void lookup.refetch();
      return;
    }
    setSubmittedId(id);
  }

  return (
    <div className="min-w-0 space-y-4">
      <Card className="min-w-0">
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>{t("ledger.strategy.lookup.title")}</CardTitle>
            <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
              {t("ledger.strategy.subtitle")}
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <div className="min-w-[12rem] flex-1 sm:max-w-sm">
              <Label htmlFor="ledger-strategy-id">{t("ledger.strategy.lookup.label")}</Label>
              <Input
                id="ledger-strategy-id"
                value={input}
                placeholder={t("ledger.strategy.lookup.placeholder")}
                onChange={(event) => setInput(event.target.value)}
                className="num"
              />
            </div>
            <Button type="submit" variant="accent" disabled={lookup.isFetching || !input.trim()}>
              {t("ledger.strategy.lookup.action")}
            </Button>
          </form>
          <p className="text-[10px] leading-relaxed text-faint">
            {t("ledger.strategy.lookup.hint")}
          </p>

          {submittedId === null ? (
            <LedgerEmpty
              title={t("ledger.strategy.lookup.idle.title")}
              body={t("ledger.strategy.lookup.idle.body")}
            />
          ) : lookup.isPending ? (
            <LedgerSkeleton rows={3} />
          ) : notFound ? (
            <LedgerEmpty
              title={t("ledger.strategy.lookup.notFound.title")}
              body={t("ledger.strategy.lookup.notFound.body")}
            />
          ) : lookup.isError ? (
            <LedgerError
              title={t("ledger.strategy.lookup.error")}
              error={lookup.error}
              onRetry={() => void lookup.refetch()}
            />
          ) : strategy ? (
            <div className="rounded-lg border border-border/70 bg-panel/20 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
                    {t("ledger.strategy.card.id")}
                  </div>
                  <div
                    className="num mt-0.5 max-w-[24rem] truncate text-[12px] text-foreground"
                    title={strategy.strategyId}
                  >
                    {strategy.strategyId}
                  </div>
                </div>
                <Badge variant={strategyStateTone(strategy.state)}>
                  {t(strategyStateKey(strategy.state))}
                </Badge>
              </div>

              <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">
                    {t("ledger.strategy.card.version")}
                  </dt>
                  <dd className="num mt-0.5 text-[12px] text-foreground">{strategy.version}</dd>
                </div>
                <div className="min-w-0 sm:col-span-2">
                  <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">
                    {t("ledger.strategy.card.reason")}
                  </dt>
                  <dd className="mt-0.5 break-words text-[12px] text-muted">
                    {strategy.reason ?? t("ledger.strategy.card.reasonNone")}
                  </dd>
                </div>
                <div className="min-w-0 sm:col-span-3">
                  <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">
                    {t("ledger.strategy.card.updatedAt")}
                  </dt>
                  <dd className="num mt-0.5 text-[11px] text-muted">
                    {formatTimestamp(strategy.updatedAt, locale)}
                  </dd>
                </div>
              </dl>

              <div className="mt-3 border-t border-border/60 pt-3">
                <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
                  {t("ledger.strategy.ladder.label")}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {LADDER.map((state) => {
                    const active = strategy.state === state;
                    return (
                      <Badge
                        key={state}
                        variant={active ? strategyStateTone(state) : "outline"}
                        className={cn(!active && "opacity-60")}
                      >
                        {t(strategyStateKey(state))}
                      </Badge>
                    );
                  })}
                  <Badge
                    variant={strategy.state === "retired" ? "down" : "outline"}
                    className={cn(strategy.state !== "retired" && "opacity-60")}
                  >
                    {t(strategyStateKey("retired"))}
                  </Badge>
                </div>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
            <a
              href={`${API_URL}/docs?lang=${locale}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 text-[10px] text-accent hover:underline"
            >
              <BookOpen className="size-3" />
              {t("ledger.strategy.apiDocs")}
            </a>
          </div>
        </CardContent>
      </Card>

      <Card className="min-w-0">
        <CardHeader className="flex-wrap items-center gap-2">
          <div className="min-w-0">
            <CardTitle>{t("ledger.strategy.graveyard.title")}</CardTitle>
            <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
              {t("ledger.strategy.graveyard.subtitle")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[10px] text-faint">
              {t("ledger.count", { count: burials.length })}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("common.refresh")}
              onClick={() => void graveyard.refetch()}
              disabled={graveyard.isFetching}
            >
              <RefreshCw className={cn("size-3.5", graveyard.isFetching && "animate-spin")} />
            </Button>
          </div>
        </CardHeader>

        {graveyard.isPending ? (
          <LedgerSkeleton rows={5} />
        ) : graveyard.isError ? (
          <LedgerError
            title={t("ledger.strategy.graveyard.error")}
            error={graveyard.error}
            onRetry={() => void graveyard.refetch()}
          />
        ) : burials.length === 0 ? (
          <LedgerEmpty
            title={t("ledger.strategy.graveyard.empty.title")}
            body={t("ledger.strategy.graveyard.empty.body")}
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table
                className="w-full min-w-[680px] text-sm"
                aria-label={t("ledger.strategy.graveyard.title")}
              >
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                    <th className="px-4 py-2.5 font-medium">
                      {t("ledger.strategy.graveyard.columns.strategyId")}
                    </th>
                    <th className="px-4 py-2.5 font-medium">
                      {t("ledger.strategy.graveyard.columns.reasonCode")}
                    </th>
                    <th className="px-4 py-2.5 font-medium">
                      {t("ledger.strategy.graveyard.columns.evidence")}
                    </th>
                    <th className="px-4 py-2.5 font-medium">
                      {t("ledger.strategy.graveyard.columns.retiredAt")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {burials.map((burial) => (
                    <tr
                      key={`${burial.strategyId}:${burial.reasonCode}`}
                      className="border-t border-border/60 align-top hover:bg-panel/20"
                    >
                      <td className="px-4 py-2.5">
                        <span
                          className="num block max-w-[14rem] truncate text-[11px] text-foreground"
                          title={burial.strategyId}
                        >
                          {burial.strategyId}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge variant="outline">{t(graveyardReasonKey(burial.reasonCode))}</Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        <p className="max-w-[26rem] break-words text-[11px] leading-relaxed text-muted">
                          {burial.evidence}
                        </p>
                      </td>
                      <td className="num whitespace-nowrap px-4 py-2.5 text-[10px] text-muted">
                        {formatTimestamp(burial.retiredAt, locale)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <LedgerPager
              page={page}
              limit={GRAVEYARD_PAGE_SIZE}
              count={burials.length}
              hasNext={hasNextPage(burials.length, GRAVEYARD_PAGE_SIZE)}
              onPrev={() => setPage((current) => Math.max(0, current - 1))}
              onNext={() => setPage((current) => current + 1)}
              disabled={graveyard.isFetching}
            />
          </>
        )}
      </Card>
    </div>
  );
}
