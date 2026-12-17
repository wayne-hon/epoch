import type { TranslationKey } from "@/lib/i18n";

/** One destination inside a group. `docs` is the external API reference. */
export type NavItem =
  | { kind: "link"; href: string; key: TranslationKey }
  | { kind: "docs"; key: TranslationKey };

export type NavGroupId = "market" | "watchlist" | "research" | "system";

export interface NavGroup {
  id: NavGroupId;
  /** Group title shown on a trigger button / collapsible row. */
  key: TranslationKey;
  items: readonly NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: "market",
    key: "nav.group.market",
    items: [{ kind: "link", href: "/", key: "nav.overview" }],
  },
  {
    id: "watchlist",
    key: "nav.watchlist",
    items: [{ kind: "link", href: "/watchlist", key: "nav.watchlist" }],
  },
  {
    id: "research",
    key: "nav.group.research",
    items: [{ kind: "link", href: "/agent", key: "nav.agent" }],
  },
  {
    id: "system",
    key: "nav.group.system",
    items: [
      { kind: "link", href: "/knowledge", key: "nav.knowledge" },
      { kind: "link", href: "/ledger", key: "nav.ledger" },
      { kind: "link", href: "/usage", key: "nav.usage" },
      { kind: "link", href: "/system/sources", key: "nav.sources" },
      { kind: "link", href: "/system/config", key: "nav.config" },
      { kind: "link", href: "/about", key: "nav.about" },
      { kind: "docs", key: "common.apiDocs" },
    ],
  },
];

/** Stable key for an item, usable as a React key and in tests. */
export function navItemKey(item: NavItem): string {
  return item.kind === "link" ? item.href : "docs";
}

/**
 * Whether `pathname` is inside the route an internal link points at.
 *
 * The overview root needs an exact match (otherwise every path would light it
 * up); every other route matches itself and its descendants.
 */
export function isHrefActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Whether one rendered item is the current page. External docs never is. */
export function isNavItemActive(pathname: string, item: NavItem): boolean {
  return item.kind === "link" && isHrefActive(pathname, item.href);
}

/** Whether any destination of the group is the current page. */
export function isNavGroupActive(pathname: string, group: NavGroup): boolean {
  return group.items.some((item) => isNavItemActive(pathname, item));
}
