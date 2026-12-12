import { describe, expect, it } from "vitest";
import { catalogStats, getCatalogEntry, searchCatalog } from "../catalog";

describe("catalog", () => {
  it("reports the imported snapshot size and categories", () => {
    const stats = catalogStats();
    expect(stats.total).toBeGreaterThan(900);
    expect(stats.source).toBe("akshare");
    expect(stats.byCategory.equity).toBeGreaterThan(300);
  });

  it("finds a known interface by id and by Chinese title", () => {
    const byId = getCatalogEntry("stock_zh_a_hist_em");
    expect(byId?.category).toBe("equity");

    const byTitle = searchCatalog({ q: "历史行情" });
    expect(byTitle.length).toBeGreaterThan(0);
  });

  it("filters by category and honours the limit", () => {
    const limited = searchCatalog({ category: "macro", limit: 3 });
    expect(limited).toHaveLength(3);
    expect(limited.every((entry) => entry.category === "macro")).toBe(true);
  });

  it("returns an empty array rather than throwing for unknown queries", () => {
    expect(searchCatalog({ q: "no-such-interface-xyz" })).toEqual([]);
    expect(getCatalogEntry("no-such-interface-xyz")).toBeNull();
  });
});
