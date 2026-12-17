"use client";

import { cn } from "@epoch/ui";
import { BookOpen, ChevronDown } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Logo } from "./logo";
import { isNavGroupActive, isNavItemActive, NAV_GROUPS, type NavGroupId, navItemKey } from "./nav";
import { PreferencesMenu } from "./preferences-menu";
import { SymbolSearch } from "./symbol-search";
import { UserMenu } from "./user-menu";

export function SiteHeader() {
  const pathname = usePathname();
  const { t, locale } = useI18n();
  const [openGroup, setOpenGroup] = useState<NavGroupId | null>(null);
  useEffect(() => {
    if (!openGroup) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Element && !event.target.closest("[data-system-menu]"))
        setOpenGroup(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [openGroup]);
  const docsHref = `${API_URL}/docs?lang=${locale}`;

  return (
    <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur-md">
      <div className="page-shell flex min-h-14 flex-wrap items-center gap-x-3 lg:flex-nowrap lg:gap-x-4">
        <Logo />

        <nav
          aria-label={t("nav.groupLabel")}
          className="order-last flex w-full items-center justify-between pb-1 lg:order-none lg:w-auto lg:gap-1 lg:pb-0"
        >
          {NAV_GROUPS.map((group) => {
            const active = isNavGroupActive(pathname, group);
            const only = group.items.length === 1 ? group.items[0] : null;
            if (only?.kind === "link")
              return (
                <Link
                  key={group.id}
                  href={only.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "rounded px-2.5 py-1.5 text-xs font-medium hover:bg-panel/50",
                    active ? "text-foreground bg-panel/70" : "text-muted",
                  )}
                >
                  {t(group.key)}
                </Link>
              );
            const open = openGroup === group.id;
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: hover reveals the dropdown; the button owns click, focus and Escape.
              <div
                key={group.id}
                className="relative"
                data-system-menu
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setOpenGroup(null);
                    event.currentTarget.querySelector("button")?.focus();
                  }
                }}
              >
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setOpenGroup(open ? null : group.id)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1.5 text-[11px] font-medium transition-colors",
                    active || open
                      ? "bg-panel/70 text-foreground"
                      : "text-muted hover:bg-panel/40 hover:text-foreground",
                  )}
                >
                  {t(group.key)}
                  <ChevronDown
                    className={cn("size-3 transition-transform", open && "rotate-180")}
                    aria-hidden
                  />
                </button>

                {open ? (
                  <div className="absolute right-0 lg:left-0 lg:right-auto top-full z-50 pt-1">
                    <div className="min-w-[10.5rem] rounded-lg border border-border/80 bg-background p-1 shadow-lg">
                      {group.items.map((item) =>
                        item.kind === "link" ? (
                          <Link
                            key={navItemKey(item)}
                            href={item.href}
                            aria-current={isNavItemActive(pathname, item) ? "page" : undefined}
                            onClick={() => setOpenGroup(null)}
                            className={cn(
                              "block rounded px-2 py-1.5 text-[11px] font-medium transition-colors",
                              isNavItemActive(pathname, item)
                                ? "bg-panel/70 text-foreground"
                                : "text-muted hover:bg-panel/40 hover:text-foreground",
                            )}
                          >
                            {t(item.key)}
                          </Link>
                        ) : (
                          <a
                            key={navItemKey(item)}
                            href={docsHref}
                            target="_blank"
                            rel="noreferrer"
                            onClick={() => setOpenGroup(null)}
                            className="flex items-center gap-1.5 rounded px-2 py-1.5 text-[11px] font-medium text-muted transition-colors hover:bg-panel/40 hover:text-foreground"
                          >
                            {t(item.key)} <BookOpen className="size-3" aria-hidden />
                          </a>
                        ),
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>

        <div className="ml-auto flex h-14 min-w-0 items-center gap-2">
          <SymbolSearch />

          <PreferencesMenu />
          <UserMenu />
        </div>
      </div>
    </header>
  );
}
