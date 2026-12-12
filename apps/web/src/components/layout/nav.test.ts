import { describe, expect, it } from "vitest";
import {
  activeNavGroup,
  activeNavItem,
  flattenNavGroups,
  isHrefActive,
  isNavGroupActive,
  isNavItemActive,
  NAV_GROUPS,
  navItemKey,
} from "./nav";

/**
 * Route inventory that existed before the grouping. The requirement is a
 * regrouping, not a rewrite: a URL may move to another group, but it may never
 * disappear or gain a redirect.
 */
const PRE_GROUPING_URLS = [
  "/",
  "/markets",
  "/cockpit",
  "/workbench",
  "/daily",
  "/agent",
  "/usage",
  "/team",
  "/research",
  "/validation",
  "/paper",
  "/risk",
  "/analytics",
  "/ledger",
  // Published after the grouping refactor: the grouped watchlist terminal.
  "/watchlist",
  // Published after the grouping refactor: the datasource console.
  "/system/sources",
  "/system/config",
  // Published after the grouping refactor: the product overview page.
  "/about",
];

const internalHrefs = NAV_GROUPS.flatMap((group) =>
  group.items.flatMap((item) => (item.kind === "link" ? [item.href] : [])),
);

describe("navigation groups", () => {
  it("keeps every previously published URL exactly once", () => {
    expect([...internalHrefs].sort()).toEqual([...PRE_GROUPING_URLS].sort());
    expect(new Set(internalHrefs).size).toBe(internalHrefs.length);
  });

  it("models four task groups and keeps the API docs as an external item", () => {
    expect(NAV_GROUPS.map((group) => group.id)).toEqual([
      "market",
      "research",
      "trading",
      "system",
    ]);
    for (const group of NAV_GROUPS) {
      expect(group.items.length).toBeGreaterThan(0);
      expect(group.key.startsWith("nav.group.")).toBe(true);
    }
    const docs = NAV_GROUPS.flatMap((group) => group.items).filter((item) => item.kind === "docs");
    expect(docs).toHaveLength(1);
    expect(docs[0]?.key).toBe("common.apiDocs");
  });

  it("flattens every destination for the rolling row", () => {
    const flat = flattenNavGroups();
    expect(flat).toHaveLength(internalHrefs.length + 1);
    expect(flat.map(navItemKey)).toContain("/cockpit");
    expect(flat.map(navItemKey)).toContain("docs");
  });

  it("matches the overview root exactly and other routes by prefix", () => {
    expect(isHrefActive("/", "/")).toBe(true);
    expect(isHrefActive("/cockpit", "/")).toBe(false);
    expect(isHrefActive("/markets", "/markets")).toBe(true);
    expect(isHrefActive("/symbols/600519.SH", "/markets")).toBe(false);
    expect(isHrefActive("/team/run-1", "/team")).toBe(true);
    // "/teamx" must not be treated as a child of "/team".
    expect(isHrefActive("/teamx", "/team")).toBe(false);
  });

  it("judges item and group activity", () => {
    const market = NAV_GROUPS.find((group) => group.id === "market");
    const research = NAV_GROUPS.find((group) => group.id === "research");
    expect(market).toBeDefined();
    expect(research).toBeDefined();
    if (!market || !research) return;

    expect(isNavGroupActive("/", market)).toBe(true);
    expect(isNavGroupActive("/", research)).toBe(false);
    expect(isNavGroupActive("/research", research)).toBe(true);

    const system = NAV_GROUPS.find((group) => group.id === "system");
    expect(system).toBeDefined();
    const docs = system?.items.find((item) => item.kind === "docs");
    expect(docs).toBeDefined();
    if (docs) {
      expect(isNavItemActive("/api", docs)).toBe(false);
      // The overview row is not a prefix match for every page.
      const overview = market.items[0];
      expect(overview).toBeDefined();
      if (overview) expect(isNavItemActive("/cockpit", overview)).toBe(false);
    }
  });

  it("finds the active group and item for a page", () => {
    expect(activeNavGroup("/")?.id).toBe("market");
    expect(activeNavGroup("/cockpit")?.id).toBe("market");
    expect(activeNavGroup("/watchlist")?.id).toBe("market");
    expect(activeNavGroup("/workbench")?.id).toBe("research");
    expect(activeNavGroup("/risk")?.id).toBe("trading");
    expect(activeNavGroup("/usage")?.id).toBe("system");
    // Detail routes reached from search stay outside the grouped navigation.
    expect(activeNavGroup("/symbols/600519.SH")).toBeNull();

    expect(navItemKey(activeNavItem("/research") ?? { kind: "docs", key: "common.apiDocs" })).toBe(
      "/research",
    );
    expect(activeNavItem("/symbols/600519.SH")).toBeNull();
  });
});
