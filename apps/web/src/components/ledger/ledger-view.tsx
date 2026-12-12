"use client";

import { Badge, buttonVariants, cn } from "@epoch/ui";
import { Info } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { authClient } from "@/lib/auth";
import { type TranslationKey, useI18n } from "@/lib/i18n";
import { AuditPanel } from "./audit-panel";
import { RegistryPanel } from "./registry-panel";
import { StrategyPanel } from "./strategy-panel";

const TABS = ["registry", "audit", "strategy"] as const;
type LedgerTab = (typeof TABS)[number];

const TAB_KEYS: Record<LedgerTab, TranslationKey> = {
  registry: "ledger.tab.registry",
  audit: "ledger.tab.audit",
  strategy: "ledger.tab.strategy",
};

/**
 * Research ledger (`/ledger`).
 *
 * Three read-only surfaces on the same evidence chain: the reproducibility
 * registry, the append-only audit log and the strategy lifecycle + graveyard.
 * Tabs are mounted on demand, so a failing/unauthorised audit read can never
 * blank the registry table, and the page keeps working when signed out.
 */
export function LedgerView() {
  const { t } = useI18n();
  const [tab, setTab] = useState<LedgerTab>("registry");
  const { data: session, isPending } = authClient.useSession();
  // The session resolves first so a signed-out visitor gets one explicit notice
  // instead of a skeleton; a 401 inside the audit tab renders its own card.
  const signedOut = !isPending && !session;

  return (
    <div className="page-shell py-6 lg:py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow">{t("ledger.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("ledger.title")}
          </h1>
          <p className="mt-2 max-w-3xl text-xs leading-relaxed text-muted sm:text-sm">
            {t("ledger.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 shrink-0 gap-1.5 px-2.5">
          {t("ledger.badge")}
        </Badge>
      </header>

      {signedOut ? (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-accent/30 bg-accent/10 px-3.5 py-2.5">
          <Info className="size-4 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-medium text-accent">{t("ledger.signIn.title")}</p>
            <p className="mt-0.5 text-[10px] leading-relaxed text-muted">
              {t("ledger.signIn.body")}
            </p>
          </div>
          <Link
            href="/login"
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0")}
          >
            {t("ledger.signIn.action")}
          </Link>
        </div>
      ) : null}

      <div className="mt-5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div
          role="tablist"
          aria-label={t("ledger.tab.label")}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border/70 bg-surface/50 p-1"
        >
          {TABS.map((key) => {
            const active = tab === key;
            return (
              <button
                key={key}
                id={`ledger-tab-${key}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`ledger-panel-${key}`}
                onClick={() => setTab(key)}
                className={cn(
                  "whitespace-nowrap rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors",
                  active
                    ? "bg-panel text-foreground shadow-sm"
                    : "text-muted hover:text-foreground",
                )}
              >
                {t(TAB_KEYS[key])}
              </button>
            );
          })}
        </div>
      </div>

      <div
        id={`ledger-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`ledger-tab-${tab}`}
        className="mt-4 min-w-0"
      >
        {tab === "registry" ? (
          <RegistryPanel />
        ) : tab === "audit" ? (
          <AuditPanel />
        ) : (
          <StrategyPanel />
        )}
      </div>
    </div>
  );
}
