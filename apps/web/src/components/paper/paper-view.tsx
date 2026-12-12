"use client";

import { Badge, Button, buttonVariants, Card, cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BookOpen, Info } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { API_URL, ApiClientError } from "@/lib/api";
import { authClient } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import {
  type PaperAccount,
  type PaperPortfolioSnapshot,
  paperAccountDetailQuery,
  paperPortfolioSnapshotQuery,
} from "@/lib/queries";
import { AccountBar } from "./account-bar";
import { DerivePortfolioBar } from "./derive-portfolio";
import { EntryForms } from "./entry-forms";
import { FillsTable } from "./fills-table";
import { isUuid } from "./format";
import { GateCard } from "./gate-card";
import { GateRecordsSection } from "./gate-records";
import { NavChart } from "./nav-chart";
import { AccountOverview } from "./overview";
import { PortfolioSnapshotCard } from "./portfolio-snapshot";
import {
  readAccounts,
  readSelectedAccountId,
  upsertAccount,
  writeAccounts,
  writeSelectedAccountId,
} from "./registry";
import {
  PaperBlockSkeleton,
  PaperEmpty,
  PaperError,
  PaperInlineNotice,
  PaperSignInCard,
  PaperStatsSkeleton,
} from "./states";

/**
 * GATE 02/03 paper-trading page (`/paper`).
 *
 * The page is an evidence viewer with two write surfaces. Account selection is
 * browser-local (the API has no "list accounts" read): a shared `?account=`
 * link, then the last selected id, then the first remembered account. Reads are
 * public, so a signed-out visitor can inspect a linked account; the write forms
 * stay behind the session, exactly like the API guard.
 */
export function PaperView({ initialAccountId }: { initialAccountId?: string }) {
  const { t, locale } = useI18n();
  const { data: session, isPending: sessionPending } = authClient.useSession();
  const signedIn = Boolean(session);

  const [accounts, setAccounts] = useState<PaperAccount[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialAccountId && isUuid(initialAccountId) ? initialAccountId : null,
  );
  const [hydrated, setHydrated] = useState(false);
  // Snapshot returned by a derivation in this session. It is scoped to the
  // account it was derived for, so switching accounts never shows another
  // book's weights.
  const [derived, setDerived] = useState<{
    accountId: string;
    snapshot: PaperPortfolioSnapshot;
  } | null>(null);

  // Hydrate the remembered list after mount: localStorage is not available
  // during server rendering, and the effect keeps the first paint deterministic.
  useEffect(() => {
    const stored = readAccounts();
    setAccounts(stored);
    setSelectedId((current) => current ?? readSelectedAccountId() ?? stored[0]?.id ?? null);
    setHydrated(true);
  }, []);

  // Persist the selection and mirror it into the URL so the evidence page is
  // shareable without a server round-trip.
  useEffect(() => {
    if (!hydrated) return;
    writeSelectedAccountId(selectedId);
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (selectedId) url.searchParams.set("account", selectedId);
    else url.searchParams.delete("account");
    const next = `${url.pathname}${url.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (next !== current) window.history.replaceState(null, "", next);
  }, [hydrated, selectedId]);

  const detailQuery = useQuery(paperAccountDetailQuery(selectedId));
  const detail = detailQuery.data;
  const refresh = () => void detailQuery.refetch();

  // Latest stored snapshot of the selected book. A 404 means "nothing derived
  // yet" and is rendered by the card as an empty state, not as a read failure.
  const portfolioQuery = useQuery(paperPortfolioSnapshotQuery(selectedId));
  const derivedSnapshot =
    derived && detail && derived.accountId === detail.account.id ? derived.snapshot : null;
  const portfolioSnapshot = derivedSnapshot ?? portfolioQuery.data?.snapshot ?? null;
  const portfolioLoading = derivedSnapshot === null && portfolioQuery.isPending;

  // A fetched account joins the remembered list, so an account opened by id
  // becomes selectable next time without a second lookup.
  useEffect(() => {
    if (!detail) return;
    setAccounts((current) => {
      const next = upsertAccount(current, detail.account);
      if (next !== current) writeAccounts(next);
      return next;
    });
  }, [detail]);

  function handleCreated(account: PaperAccount) {
    setAccounts((current) => {
      const next = upsertAccount(current, account);
      writeAccounts(next);
      return next;
    });
    setSelectedId(account.id);
  }

  const notFound = detailQuery.error instanceof ApiClientError && detailQuery.error.status === 404;

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow">{t("paper.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("paper.title")}
          </h1>
          <p className="mt-2 max-w-3xl text-xs leading-relaxed text-muted sm:text-sm">
            {t("paper.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 shrink-0 gap-1.5 px-2.5">
          {t("paper.badge")}
        </Badge>
      </header>

      <div className="mt-5 space-y-4">
        <AccountBar
          accounts={accounts}
          selectedId={selectedId}
          signedIn={signedIn}
          loading={detailQuery.isFetching}
          onSelect={setSelectedId}
          onCreated={handleCreated}
          onRefresh={refresh}
        />

        {!sessionPending && !signedIn ? (
          <PaperInlineNotice>{t("paper.signIn.body")}</PaperInlineNotice>
        ) : null}

        {!hydrated ? (
          <div className="space-y-4">
            <PaperStatsSkeleton />
            <PaperBlockSkeleton height="h-64" />
          </div>
        ) : selectedId === null ? (
          signedIn ? (
            <Card className="min-w-0">
              <PaperEmpty title={t("paper.empty.title")} body={t("paper.empty.body")} />
            </Card>
          ) : (
            <PaperSignInCard title={t("paper.empty.title")} body={t("paper.empty.body")} />
          )
        ) : detailQuery.isPending ? (
          <div className="space-y-4">
            <PaperStatsSkeleton />
            <PaperBlockSkeleton height="h-44" />
            <div className="grid gap-3 lg:grid-cols-2">
              <PaperBlockSkeleton height="h-64" />
              <PaperBlockSkeleton height="h-64" />
            </div>
            <PaperBlockSkeleton height="h-56" />
            <PaperBlockSkeleton height="h-40" />
          </div>
        ) : notFound ? (
          <Card className="min-w-0">
            <PaperEmpty
              title={t("paper.account.notFound.title")}
              body={t("paper.account.notFound.body")}
              action={
                <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
                  {t("paper.account.notFound.action")}
                </Button>
              }
            />
          </Card>
        ) : detailQuery.isError ? (
          <PaperError title={t("paper.error.title")} error={detailQuery.error} onRetry={refresh} />
        ) : detail ? (
          <div className="space-y-4">
            <AccountOverview
              detail={detail}
              actions={
                <DerivePortfolioBar
                  accountId={detail.account.id}
                  signedIn={signedIn}
                  onDerived={(snapshot) => setDerived({ accountId: detail.account.id, snapshot })}
                />
              }
            />

            <PortfolioSnapshotCard
              snapshot={portfolioSnapshot}
              loading={portfolioLoading}
              error={derivedSnapshot ? null : portfolioQuery.error}
              notFound={
                portfolioQuery.error instanceof ApiClientError &&
                portfolioQuery.error.status === 404
              }
              onRetry={() => void portfolioQuery.refetch()}
              gatePending={detail.gates.paper.status === "pending"}
            />

            <section className="min-w-0 space-y-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium tracking-tight text-foreground">
                  {t("paper.gate.title")}
                </h2>
                <p className="mt-1 max-w-3xl text-[11px] leading-relaxed text-muted">
                  {t("paper.gate.subtitle")}
                </p>
              </div>
              {/* Cross-reference: a pending gate with no stored snapshot means the
                  evidence chain has not reached the portfolio step yet. */}
              {detail.gates.paper.status === "pending" &&
              !portfolioLoading &&
              portfolioSnapshot === null ? (
                <p className="flex items-start gap-1.5 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[10px] leading-relaxed text-warning">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
                  <span className="min-w-0 break-words">{t("paper.portfolio.gateHint")}</span>
                </p>
              ) : null}
              <div className="grid items-start gap-3 lg:grid-cols-2">
                <GateCard mode="paper" gate={detail.gates.paper} />
                <GateCard mode="small_capital" gate={detail.gates.smallCapital} />
              </div>
              {/* The persisted verdicts are separate evidence from the live
                  evaluation above: only a stored record can justify a promotion. */}
              <GateRecordsSection accountId={detail.account.id} records={detail.gateRecords} />
            </section>

            <NavChart points={detail.nav} initialCapital={detail.account.initialCapital} />

            <FillsTable fills={detail.fills} />

            {signedIn ? (
              <EntryForms accountId={detail.account.id} />
            ) : (
              <PaperSignInCard title={t("paper.readOnly.title")} body={t("paper.readOnly.body")} />
            )}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
            <Info className="mt-px size-3 shrink-0" aria-hidden />
            {t("paper.footer.note")}
          </p>
          <Link
            href={`${API_URL}/docs?lang=${locale}`}
            target="_blank"
            rel="noreferrer"
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "h-auto shrink-0 gap-1 px-1.5 py-1 text-[10px] text-accent hover:underline",
            )}
          >
            <BookOpen className="size-3" />
            {t("paper.apiDocs")}
          </Link>
        </div>
      </div>
    </div>
  );
}
