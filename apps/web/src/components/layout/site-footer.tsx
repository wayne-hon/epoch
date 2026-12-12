"use client";

import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type TranslationKey, useI18n } from "@/lib/i18n";

const links: Array<{ href: string; key: TranslationKey }> = [
  { href: "/markets", key: "nav.markets" },
  { href: "/agent", key: "nav.agent" },
  { href: "/research", key: "nav.research" },
];

export function SiteFooter() {
  const { t } = useI18n();
  const pathname = usePathname();

  /* The market desk and the watchlist terminal are one-screen layouts: their
     root is exactly `100dvh − header`, so any footer would push the document
     into a scrollbar. Every other page keeps the footer. */
  if (
    pathname === "/" ||
    pathname === "/markets" ||
    pathname === "/watchlist" ||
    pathname === "/agent"
  )
    return null;

  return (
    <footer className="mt-16 border-t border-border/70">
      <div className="page-shell flex flex-col gap-6 py-8 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm font-medium text-foreground">Epoch</p>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-faint">{t("footer.tagline")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-muted">
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="transition-colors hover:text-foreground"
            >
              {t(link.key)}
            </Link>
          ))}
          <a
            href="https://nextjs.org/docs"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
          >
            {t("footer.stack")} <ArrowUpRight className="size-3" />
          </a>
          <span className="text-faint">
            {t("footer.rights", { year: new Date().getFullYear() })}
          </span>
        </div>
      </div>
    </footer>
  );
}
