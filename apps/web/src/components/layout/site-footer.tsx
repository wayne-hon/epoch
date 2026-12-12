"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { type TranslationKey, useI18n } from "@/lib/i18n";

const links: Array<{ href: string; key: TranslationKey }> = [
  { href: "/markets", key: "nav.markets" },
  { href: "/agent", key: "nav.agent" },
  { href: "/research", key: "nav.research" },
  { href: "/about", key: "nav.about" },
];

export function SiteFooter() {
  const { t } = useI18n();
  const pathname = usePathname();

  /* The market desk and the watchlist terminal are one-screen layouts: their
     root is exactly `100dvh - header`, so any footer would push the document
     into a scrollbar. Every other page keeps the footer. */
  if (
    pathname === "/" ||
    pathname === "/markets" ||
    pathname === "/watchlist" ||
    pathname === "/agent"
  )
    return null;

  return (
    <footer className="mt-12 border-t border-border/70">
      <div className="page-shell flex flex-wrap items-center justify-between gap-3 py-4 text-[10px] text-faint">
        <span>{t("footer.rights", { year: new Date().getFullYear() })}</span>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted">
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="transition-colors hover:text-foreground"
            >
              {t(link.key)}
            </Link>
          ))}
        </div>
      </div>
    </footer>
  );
}
