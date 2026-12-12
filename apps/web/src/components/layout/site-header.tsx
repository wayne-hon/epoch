"use client";

import { cn } from "@epoch/ui";
import { BookOpen, ChevronDown } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Logo } from "./logo";
import {
  activeNavGroup,
  flattenNavGroups,
  isNavGroupActive,
  isNavItemActive,
  NAV_GROUPS,
  type NavGroup,
  type NavGroupId,
  navItemKey,
} from "./nav";
import { PreferencesMenu } from "./preferences-menu";
import { SymbolSearch } from "./symbol-search";
import { UserMenu } from "./user-menu";

/**
 * Three presentations of one navigation model (`./nav.ts`):
 *
 * - ≥1366px: four group triggers with a hover/click dropdown. The row is short
 *   enough to fit beside the logo and the actions, so the old fourteen-link row
 *   (measured at ~1313px of content) is no longer needed at that width;
 * - 768–1365px: the flat, horizontally scrolling row. It keeps every entry one
 *   tap away on a laptop without opening a menu, and it is what the existing
 *   navigation e2e spec drives;
 * - <768px: collapsible groups. Only the group owning the current page starts
 *   open, so the sticky header stays small on a 390px phone.
 *
 * The current page is highlighted in every presentation through the same
 * `isNavItemActive` / `isNavGroupActive` rules.
 */
export function SiteHeader() {
  const pathname = usePathname();
  const { t, locale } = useI18n();
  const [openGroup, setOpenGroup] = useState<NavGroupId | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<NavGroupId[]>(() => {
    const active = activeNavGroup(pathname);
    return active ? [active.id] : [];
  });

  // A client-side navigation must not leave a dropdown hanging over the new page,
  // and the phone list should always reveal the group the visitor landed in.
  useEffect(() => {
    setOpenGroup(null);
    const active = activeNavGroup(pathname);
    if (!active) return;
    setExpandedGroups((current) =>
      current.includes(active.id) ? current : [...current, active.id],
    );
  }, [pathname]);

  const toggleGroup = (id: NavGroupId) =>
    setExpandedGroups((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );

  const docsHref = `${API_URL}/docs?lang=${locale}`;

  return (
    <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur-md">
      <div className="page-shell flex h-14 items-center gap-3 sm:gap-4">
        <Logo />

        {/* Desktop: grouped dropdowns. The row only appears from 1366px, matching
            the old measured breakpoint, so 1280 keeps the flat rolling row. */}
        <nav
          aria-label={t("nav.groupLabel")}
          className="hidden items-center gap-0.5 min-[1366px]:flex"
        >
          {NAV_GROUPS.map((group) => {
            const active = isNavGroupActive(pathname, group);
            const open = openGroup === group.id;
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: hover reveals the dropdown; the button owns click, focus and Escape.
              <div
                key={group.id}
                className="relative"
                onMouseEnter={() => setOpenGroup(group.id)}
                onMouseLeave={() =>
                  setOpenGroup((current) => (current === group.id ? null : current))
                }
                onKeyDown={(event) => {
                  if (event.key === "Escape") setOpenGroup(null);
                }}
              >
                <button
                  type="button"
                  aria-expanded={open}
                  aria-haspopup="true"
                  onClick={() => setOpenGroup(group.id)}
                  onFocus={() => setOpenGroup(group.id)}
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
                  <div className="absolute left-0 top-full z-50 pt-1">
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

        <div className="ml-auto flex items-center gap-2">
          <SymbolSearch />
          <a
            href={docsHref}
            target="_blank"
            rel="noreferrer"
            className="hidden items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted transition-colors hover:bg-panel/50 hover:text-foreground sm:flex"
          >
            <BookOpen className="size-3.5" /> {t("common.api")}
          </a>
          <PreferencesMenu />
          <UserMenu />
        </div>
      </div>

      {/* Mid widths: every destination on one rolling row, unchanged behaviour. */}
      <nav
        aria-label={t("nav.groupLabel")}
        className="page-shell hidden h-9 items-center gap-1 overflow-x-auto border-t border-border/50 [scrollbar-width:none] min-[768px]:flex min-[1366px]:hidden [&::-webkit-scrollbar]:hidden"
      >
        {flattenNavGroups().map((item) =>
          item.kind === "link" ? (
            <Link
              key={navItemKey(item)}
              href={item.href}
              aria-current={isNavItemActive(pathname, item) ? "page" : undefined}
              className={cn(
                "shrink-0 whitespace-nowrap rounded px-2 py-1 text-[11px] font-medium transition-colors",
                isNavItemActive(pathname, item)
                  ? "bg-panel/70 text-foreground"
                  : "text-muted hover:text-foreground",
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
              className="ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] text-faint"
            >
              {t(item.key)} <BookOpen className="size-3" />
            </a>
          ),
        )}
      </nav>

      {/* Phone: collapsible groups inside the sticky header. */}
      <nav
        aria-label={t("nav.groupLabel")}
        className="page-shell border-t border-border/50 md:hidden"
      >
        {NAV_GROUPS.map((group) => (
          <MobileGroup
            key={group.id}
            group={group}
            open={expandedGroups.includes(group.id)}
            onToggle={() => toggleGroup(group.id)}
            docsHref={docsHref}
          />
        ))}
      </nav>
    </header>
  );
}

function MobileGroup({
  group,
  open,
  onToggle,
  docsHref,
}: {
  group: NavGroup;
  open: boolean;
  onToggle: () => void;
  docsHref: string;
}) {
  const pathname = usePathname();
  const { t } = useI18n();
  const active = isNavGroupActive(pathname, group);
  const panelId = `nav-group-${group.id}`;

  return (
    <div className="border-b border-border/40 last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        className={cn(
          "flex h-8 w-full items-center justify-between gap-2 text-[11px] font-medium transition-colors",
          active ? "text-foreground" : "text-muted",
        )}
      >
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className={cn("size-1.5 rounded-full", active ? "bg-accent" : "bg-border")}
          />
          {t(group.key)}
        </span>
        <ChevronDown
          aria-hidden
          className={cn("size-3 text-faint transition-transform", open && "rotate-180")}
        />
      </button>

      {open ? (
        <ul id={panelId} className="flex flex-wrap gap-1 pb-1.5">
          {group.items.map((item) => (
            <li key={navItemKey(item)}>
              {item.kind === "link" ? (
                <Link
                  href={item.href}
                  aria-current={isNavItemActive(pathname, item) ? "page" : undefined}
                  className={cn(
                    "inline-flex rounded px-2 py-1 text-[11px] font-medium transition-colors",
                    isNavItemActive(pathname, item)
                      ? "bg-panel/70 text-foreground"
                      : "text-muted hover:text-foreground",
                  )}
                >
                  {t(item.key)}
                </Link>
              ) : (
                <a
                  href={docsHref}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-muted transition-colors hover:text-foreground"
                >
                  {t(item.key)} <BookOpen className="size-3" aria-hidden />
                </a>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
