import { describe, expect, it } from "vitest";
import {
  CHANGE_THRESHOLDS,
  changeBucket,
  changeTextClass,
  effectiveWeight,
  groupAverageChange,
  layoutTreemap,
  sortTreemapGroups,
  sortTreemapNodes,
  squarify,
  TILE_SURFACE_CLASS,
  type TreemapGroupInput,
  type TreemapNodeInput,
} from "./treemap-model";

function node(overrides: Partial<TreemapNodeInput> & { symbol: string }): TreemapNodeInput {
  return {
    name: overrides.symbol,
    price: 10,
    changePercent: 0.01,
    weight: 1,
    ...overrides,
  };
}

function area(rect: { width: number; height: number }): number {
  return rect.width * rect.height;
}

describe("squarify", () => {
  it("keeps tile areas proportional to their weights", () => {
    const placed = squarify(
      [
        { key: "a", weight: 6 },
        { key: "b", weight: 3 },
        { key: "c", weight: 1 },
      ],
      { x: 0, y: 0, width: 400, height: 200 },
    );
    const byKey = new Map(placed.map((item) => [item.key, item.rect]));
    const a = byKey.get("a");
    const b = byKey.get("b");
    const c = byKey.get("c");
    expect(a && b && c).toBeTruthy();
    if (!a || !b || !c) return;
    expect(area(a) / area(c)).toBeCloseTo(6, 5);
    expect(area(b) / area(c)).toBeCloseTo(3, 5);
  });

  it("covers the rectangle and never overflows it", () => {
    const rect = { x: 12, y: 8, width: 500, height: 240 };
    const placed = squarify(
      Array.from({ length: 17 }, (_, index) => ({ key: `s${index}`, weight: index + 1 })),
      rect,
    );
    let areaSum = 0;
    for (const item of placed) {
      areaSum += area(item.rect);
      expect(item.rect.x).toBeGreaterThanOrEqual(rect.x - 1e-6);
      expect(item.rect.y).toBeGreaterThanOrEqual(rect.y - 1e-6);
      expect(item.rect.x + item.rect.width).toBeLessThanOrEqual(rect.x + rect.width + 1e-6);
      expect(item.rect.y + item.rect.height).toBeLessThanOrEqual(rect.y + rect.height + 1e-6);
    }
    expect(areaSum).toBeCloseTo(area(rect), 3);
  });

  it("never overlaps two tiles", () => {
    const placed = squarify(
      Array.from({ length: 12 }, (_, index) => ({ key: `s${index}`, weight: 12 - index })),
      { x: 0, y: 0, width: 320, height: 320 },
    );
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const left = placed[i];
        const right = placed[j];
        if (!left || !right) continue;
        const overlapWidth = Math.max(
          0,
          Math.min(left.rect.x + left.rect.width, right.rect.x + right.rect.width) -
            Math.max(left.rect.x, right.rect.x),
        );
        const overlapHeight = Math.max(
          0,
          Math.min(left.rect.y + left.rect.height, right.rect.y + right.rect.height) -
            Math.max(left.rect.y, right.rect.y),
        );
        expect(overlapWidth * overlapHeight, `${left.key} vs ${right.key}`).toBeLessThan(1e-6);
      }
    }
  });

  it("returns nothing for an empty or non-positive rectangle", () => {
    expect(squarify([], { x: 0, y: 0, width: 100, height: 100 })).toEqual([]);
    expect(squarify([{ key: "a", weight: 1 }], { x: 0, y: 0, width: 0, height: 100 })).toEqual([]);
  });

  it("keeps zero-weight items out instead of dividing by zero", () => {
    const placed = squarify(
      [
        { key: "zero", weight: 0 },
        { key: "one", weight: 1 },
      ],
      { x: 0, y: 0, width: 100, height: 100 },
    );
    expect(placed.map((item) => item.key)).toEqual(["one"]);
  });
});

describe("layoutTreemap", () => {
  const groups: TreemapGroupInput[] = [
    {
      key: "tech",
      label: "Tech",
      nodes: [
        node({ symbol: "A", weight: 9, changePercent: 0.1 }),
        node({ symbol: "B", weight: 1, changePercent: -0.05 }),
      ],
    },
    {
      key: "bank",
      label: "Banks",
      nodes: [node({ symbol: "C", weight: 10, changePercent: 0.02 })],
    },
  ];

  it("reserves a header band and places every node inside its group", () => {
    const layout = layoutTreemap(groups, { width: 600, height: 300, headerHeight: 20, gap: 2 });
    expect(layout.groups).toHaveLength(2);
    for (const group of layout.groups) {
      expect(group.headerRect.height).toBeGreaterThan(0);
      for (const tile of group.tiles) {
        expect(tile.rect.y).toBeGreaterThanOrEqual(group.rect.y + group.headerRect.height - 1e-6);
        expect(tile.rect.y + tile.rect.height).toBeLessThanOrEqual(
          group.rect.y + group.rect.height + 1e-6,
        );
        expect(tile.rect.x).toBeGreaterThanOrEqual(group.rect.x - 1e-6);
        expect(tile.rect.x + tile.rect.width).toBeLessThanOrEqual(
          group.rect.x + group.rect.width + 1e-6,
        );
      }
    }
  });

  it("orders groups by total weight and reports the weighted average change", () => {
    const layout = layoutTreemap(groups, { width: 600, height: 300 });
    expect(layout.groups[0]?.key).toBe("bank");
    const tech = layout.groups.find((group) => group.key === "tech");
    expect(tech?.averageChange).toBeCloseTo((0.1 * 9 + -0.05) / 10, 6);
  });

  it("falls back to equal weights when every node has no weight", () => {
    const equal = layoutTreemap(
      [
        {
          key: "g",
          label: "G",
          nodes: [node({ symbol: "X", weight: null }), node({ symbol: "Y", weight: null })],
        },
      ],
      { width: 200, height: 200, headerHeight: 0, gap: 0 },
    );
    const tiles = equal.groups[0]?.tiles ?? [];
    expect(tiles).toHaveLength(2);
    const first = tiles[0];
    const second = tiles[1];
    if (!first || !second) return;
    expect(area(first.rect)).toBeCloseTo(area(second.rect), 4);
  });

  it("returns an empty layout for zero size or an empty group list", () => {
    expect(layoutTreemap(groups, { width: 0, height: 100 })).toEqual({ groups: [] });
    expect(layoutTreemap([], { width: 100, height: 100 })).toEqual({ groups: [] });
    expect(layoutTreemap([{ key: "g", label: "G", nodes: [] }], { width: 50, height: 50 })).toEqual(
      {
        groups: [],
      },
    );
  });
});

describe("colour buckets", () => {
  it("maps the A-share limits and the flat band to their buckets", () => {
    expect(changeBucket(CHANGE_THRESHOLDS.limitUp)).toBe("limitUp");
    expect(changeBucket(0.11)).toBe("limitUp");
    expect(changeBucket(0.06)).toBe("strongUp");
    expect(changeBucket(0.01)).toBe("up");
    expect(changeBucket(0)).toBe("flat");
    expect(changeBucket(0.001)).toBe("flat");
    expect(changeBucket(-0.01)).toBe("down");
    expect(changeBucket(-0.06)).toBe("strongDown");
    expect(changeBucket(-0.11)).toBe("limitDown");
  });

  it("treats non-finite changes as flat", () => {
    expect(changeBucket(Number.NaN)).toBe("flat");
    expect(changeBucket(Number.POSITIVE_INFINITY)).toBe("flat");
    expect(changeBucket(Number.NEGATIVE_INFINITY)).toBe("flat");
  });

  it("swaps the western colour tokens so rising reads red", () => {
    expect(changeTextClass(0.02)).toBe("text-down");
    expect(changeTextClass(-0.02)).toBe("text-up");
    expect(changeTextClass(0)).toBe("text-muted");
    expect(TILE_SURFACE_CLASS.up).toContain("bg-down");
    expect(TILE_SURFACE_CLASS.down).toContain("bg-up");
  });
});

describe("sorting and weights", () => {
  it("normalises missing weights to one", () => {
    expect(effectiveWeight({ weight: null })).toBe(1);
    expect(effectiveWeight({ weight: 0 })).toBe(1);
    expect(effectiveWeight({ weight: Number.NaN })).toBe(1);
    expect(effectiveWeight({ weight: 4 })).toBe(4);
  });

  it("sorts groups and nodes by weight, deterministically", () => {
    const sorted = sortTreemapGroups([
      { key: "b", label: "B", nodes: [node({ symbol: "b1", weight: 2 })] },
      { key: "a", label: "A", nodes: [node({ symbol: "a1", weight: 5 })] },
      { key: "c", label: "C", nodes: [] },
    ]);
    expect(sorted.map((group) => group.key)).toEqual(["a", "b"]);

    const nodes = sortTreemapNodes([
      node({ symbol: "Z", weight: 1 }),
      node({ symbol: "Y", weight: 9 }),
      node({ symbol: "X", weight: 1 }),
    ]);
    expect(nodes.map((entry) => entry.symbol)).toEqual(["Y", "X", "Z"]);
  });

  it("computes a weighted average and survives an empty group", () => {
    expect(groupAverageChange([])).toBe(0);
    expect(
      groupAverageChange([
        node({ symbol: "a", changePercent: 0.1, weight: 3 }),
        node({ symbol: "b", changePercent: -0.1, weight: 1 }),
      ]),
    ).toBeCloseTo(0.05, 6);
  });
});
