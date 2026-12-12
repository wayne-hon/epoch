"use client";

import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { type TranslationKey, useI18n } from "@/lib/i18n";

interface Section {
  href: string;
  title: TranslationKey;
  description: TranslationKey;
}

/**
 * The product narrative lives here, once, instead of on every page header.
 *
 * Each entry reuses that page's own title/description from the dictionary, so
 * the about page cannot drift from what the feature actually is.
 */
const SECTIONS: readonly Section[] = [
  { href: "/markets", title: "markets.title", description: "markets.subtitle" },
  { href: "/cockpit", title: "cockpit.title", description: "cockpit.subtitle" },
  { href: "/research", title: "research.title", description: "research.subtitle" },
  { href: "/validation", title: "validation.title", description: "validation.subtitle" },
  { href: "/team", title: "team.title", description: "team.subtitle" },
  { href: "/ledger", title: "ledger.title", description: "ledger.subtitle" },
  { href: "/paper", title: "paper.title", description: "paper.subtitle" },
  { href: "/risk", title: "risk.title", description: "risk.subtitle" },
  { href: "/analytics", title: "analytics.title", description: "analytics.subtitle" },
  { href: "/daily", title: "daily.title", description: "daily.subtitle" },
  { href: "/agent", title: "agent.title", description: "agent.subtitle" },
  { href: "/workbench", title: "workbench.title", description: "workbench.subtitle" },
  { href: "/system/sources", title: "sources.title", description: "sources.subtitle" },
  { href: "/system/config", title: "system.config.title", description: "system.config.subtitle" },
];

export function AboutView() {
  const { t } = useI18n();

  return (
    <div className="page-shell py-6 lg:py-8">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
        {t("about.title")}
      </h1>
      <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted">{t("about.intro")}</p>

      <h2 className="mt-8 text-[10px] uppercase tracking-[0.14em] text-faint">
        {t("about.sections")}
      </h2>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {SECTIONS.map((section) => (
          <Link
            key={section.href}
            href={section.href}
            className="group rounded-lg border border-border/80 bg-surface/40 p-3 transition-colors hover:border-border-strong"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-foreground">{t(section.title)}</span>
              <ArrowUpRight className="size-3 text-faint transition-colors group-hover:text-foreground" />
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">{t(section.description)}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}
