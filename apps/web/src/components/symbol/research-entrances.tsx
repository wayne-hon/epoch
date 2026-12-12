"use client";

import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";
import { SymbolPanel } from "./symbol-panel";

/**
 * Research shortcuts (filter row under the chart): validation / workbench / agent,
 * each carrying the current symbol. Rendered as compact rows instead of large
 * cards so the page keeps its terminal density.
 */
export function ResearchEntrances({ symbol }: { symbol: string }) {
  const { t } = useI18n();
  const encoded = encodeURIComponent(symbol);

  const links = [
    { href: `/validation?symbol=${encoded}`, label: t("symbol.research.validation.title") },
    { href: "/workbench", label: t("symbol.research.workbench.title") },
    { href: `/agent?symbol=${encoded}`, label: t("symbol.research.agent.title") },
  ];

  return (
    <SymbolPanel title={t("symbol.research.title")} bodyClassName="px-1.5 py-1">
      <div className="flex flex-wrap gap-1">
        {links.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            className="inline-flex h-5 items-center gap-1 rounded-sm border border-border/70 px-1.5 text-[10px] text-muted transition-colors hover:border-accent/50 hover:text-foreground"
          >
            {link.label}
            <ArrowUpRight className="size-2.5 text-faint" />
          </Link>
        ))}
      </div>
    </SymbolPanel>
  );
}
