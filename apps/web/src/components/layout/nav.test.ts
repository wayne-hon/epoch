import { expect, it } from "vitest";
import { isNavGroupActive, NAV_GROUPS, navItemKey } from "./nav";

it("keeps three direct links and only system nested", () => {
  expect(NAV_GROUPS.map((g) => [g.id, ...g.items.map(navItemKey)])).toEqual([
    ["market", "/"],
    ["watchlist", "/watchlist"],
    ["research", "/agent"],
    [
      "system",
      "/knowledge",
      "/ledger",
      "/usage",
      "/system/sources",
      "/system/config",
      "/about",
      "docs",
    ],
  ]);
});
it.each([
  ["/", "market"],
  ["/watchlist", "watchlist"],
  ["/agent", "research"],
  ["/system/config", "system"],
  ["/usage/detail", "system"],
  ["/usageX", undefined],
])("matches only the owning navigation entry for %s", (path, id) => {
  expect(NAV_GROUPS.find((g) => isNavGroupActive(path!, g))?.id).toBe(id);
});
