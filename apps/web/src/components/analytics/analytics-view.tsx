"use client";

import { Badge, buttonVariants, cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Info } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { API_URL, ApiClientError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { alphaDecayQuery, attributionQuery } from "@/lib/queries";
import { AlphaDecayCard } from "./alpha-decay-card";
import { AttributionCard } from "./attribution-card";
import { DEFAULT_BENCHMARK, DEFAULT_DAYS, isUuid } from "./format";
import { AnalyticsQueryPanel, type AnalyticsQueryParams } from "./query-panel";
import { AnalyticsEmptyCard, AnalyticsSignInCard } from "./states";

/**
 * Analytics page (`/analytics`): approximate Brinson attribution + the
 * Alpha-decay monitor for one paper account.
 *
 * The page is a read surface over evidence that is already stored (daily NAV,
 * the latest portfolio snapshot, benchmark index closes); nothing is computed or
 * written client-side. The account id (and benchmark/window) is committed by the
 * form — a shared `?account=` link pre-commits it — and both reports are then
 * fetched independently, so a missing portfolio book cannot take down the
 * Alpha-decay monitor and vice versa.
 *
 * A 401 from either read renders one sign-in card: that is the honest state for
 * a deployment with auth configured, while an auth-less local boot (`auth:
 * null`) answers 200 and stays usable without a session.
 */
export function AnalyticsView({ initialAccountId }: { initialAccountId?: string }) {
  const { t, locale } = useI18n();

  const initial: AnalyticsQueryParams | null =
    initialAccountId && isUuid(initialAccountId)
      ? { accountId: initialAccountId.trim(), benchmark: DEFAULT_BENCHMARK, days: DEFAULT_DAYS }
      : null;
  const [committed, setCommitted] = useState<AnalyticsQueryParams | null>(initial);

  const attribution = useQuery({
    ...attributionQuery({
      accountId: committed?.accountId ?? "",
      ...(committed?.benchmark ? { benchmark: committed.benchmark } : {}),
      ...(committed?.days === undefined ? {} : { days: committed.days }),
    }),
    enabled: committed !== null,
  });
  const alphaDecay = useQuery({
    ...alphaDecayQuery({
      accountId: committed?.accountId ?? "",
      ...(committed?.days === undefined ? {} : { window: committed.days }),
    }),
    enabled: committed !== null,
  });

  const unauthorized = [attribution.error, alphaDecay.error].some(
    (error) => error instanceof ApiClientError && error.status === 401,
  );
  const busy = attribution.isFetching || alphaDecay.isFetching;

  function commit(params: AnalyticsQueryParams) {
    setCommitted(params);
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("account", params.accountId);
    const next = `${url.pathname}${url.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (next !== current) window.history.replaceState(null, "", next);
  }

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow">{t("analytics.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("analytics.title")}
          </h1>
          <p className="mt-2 max-w-3xl text-xs leading-relaxed text-muted sm:text-sm">
            {t("analytics.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 shrink-0 gap-1.5 px-2.5">
          {t("analytics.badge")}
        </Badge>
      </header>

      <div className="mt-5 space-y-4">
        <AnalyticsQueryPanel initialAccountId={initial?.accountId} busy={busy} onQuery={commit} />

        {unauthorized ? (
          <AnalyticsSignInCard
            title={t("analytics.signIn.title")}
            body={t("analytics.signIn.body")}
            actionLabel={t("analytics.signIn.action")}
          />
        ) : committed === null ? (
          <AnalyticsEmptyCard title={t("analytics.empty.title")} body={t("analytics.empty.body")} />
        ) : (
          <div className="space-y-4">
            <AttributionCard query={attribution} />
            <AlphaDecayCard query={alphaDecay} />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
            <Info className="mt-px size-3 shrink-0" aria-hidden />
            {t("analytics.footer.note")}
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
            {t("analytics.apiDocs")}
          </Link>
        </div>
      </div>
    </div>
  );
}
