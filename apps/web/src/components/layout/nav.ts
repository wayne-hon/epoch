import type { TranslationKey } from "@/lib/i18n";

/**
 * Navigation model.
 *
 * The header is the only place the whole product surface is listed, so it is
 * rebuilt around four task groups (market / research / trading / system). This
 * module owns the data and the "is this current?" rules; the components own the
 * three presentations (desktop dropdowns, the mid-width rolling row and the
 * phone's collapsible list). Keeping the rules here makes them unit-testable
 * without a DOM and keeps all three presentations honest about the active page.
 *
 * Every previously published URL is kept as-is: the groups are a regrouping of
 * the same routes, never a redirect or a renamed path.
 */

/** One destination inside a group. `docs` is the external API reference. */
export type NavItem =
  | { kind: "link"; href: string; key: TranslationKey }
  | { kind: "docs"; key: TranslationKey };

export type NavGroupId = "market" | "research" | "trading" | "system";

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
    items: [
      { kind: "link", href: "/", key: "nav.overview" },
      { kind: "link", href: "/cockpit", key: "nav.cockpit" },
      { kind: "link", href: "/markets", key: "nav.markets" },
      { kind: "link", href: "/watchlist", key: "nav.watchlist" },
    ],
  },
  {
    id: "research",
    key: "nav.group.research",
    items: [
      { kind: "link", href: "/agent", key: "nav.agent" },
      { kind: "link", href: "/research", key: "nav.research" },
      { kind: "link", href: "/validation", key: "nav.validation" },
      { kind: "link", href: "/team", key: "nav.team" },
      { kind: "link", href: "/workbench", key: "nav.workbench" },
    ],
  },
  {
    id: "trading",
    key: "nav.group.trading",
    items: [
      { kind: "link", href: "/daily", key: "nav.daily" },
      { kind: "link", href: "/paper", key: "nav.paper" },
      { kind: "link", href: "/risk", key: "nav.risk" },
      { kind: "link", href: "/analytics", key: "nav.analytics" },
    ],
  },
  {
    id: "system",
    key: "nav.group.system",
    items: [
      { kind: "link", href: "/ledger", key: "nav.ledger" },
      { kind: "link", href: "/usage", key: "nav.usage" },
      { kind: "link", href: "/system/sources", key: "nav.sources" },
      { kind: "link", href: "/system/config", key: "nav.config" },
      { kind: "link", href: "/about", key: "nav.about" },
      { kind: "docs", key: "common.apiDocs" },
    ],
  },
];

/** Every group's items flattened, in menu order (the mid-width rolling row). */
export function flattenNavGroups(groups: readonly NavGroup[] = NAV_GROUPS): NavItem[] {
  return groups.flatMap((group) => [...group.items]);
}

/** Stable key for an item, usable as a React key and in tests. */
export function navItemKey(item: NavItem): string {
  return item.kind === "link" ? item.href : "docs";
}

/**
 * Whether `pathname` is inside the route an internal link points at.
 *
 * The overview root needs an exact match (otherwise every path would light it
 * up); every other route matches itself and its descendants, so an instrument
 * page keeps 行情 highlighted.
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

/**
 * The group that owns the current page (null on routes outside the navigation,
 * such as the instrument detail page reached from a search result).
 */
export function activeNavGroup(
  pathname: string,
  groups: readonly NavGroup[] = NAV_GROUPS,
): NavGroup | null {
  return groups.find((group) => isNavGroupActive(pathname, group)) ?? null;
}

/** The item of the active group that is the current page, when there is one. */
export function activeNavItem(
  pathname: string,
  groups: readonly NavGroup[] = NAV_GROUPS,
): NavItem | null {
  for (const group of groups) {
    const item = group.items.find((candidate) => isNavItemActive(pathname, candidate));
    if (item) return item;
  }
  return null;
}
