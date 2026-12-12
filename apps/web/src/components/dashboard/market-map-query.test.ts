import { describe, expect, it } from "vitest";
import { parseMarketMap } from "@/lib/queries";

/** Builds a payload in the documented `/api/v1/market/map` wire shape. */
function mapPayload(groups: Array<{ industry: string; nodes: unknown[] }>) {
  return {
    status: "ok",
    data: {
      asOf: "2026-12-05",
      source: "stored",
      groups: groups.map((group, index) => ({
        industry: group.industry,
        changePercent: 0.01 * (index + 1),
        nodes: group.nodes,
      })),
      breadth: {
        bins: [
          { bucket: "≤-7%", count: 3 },
          { bucket: "-7%~-5%", count: 6 },
          { bucket: "-5%~-3%", count: 11 },
          { bucket: "-3%~-1%", count: 40 },
          { bucket: "-1%~+1%", count: 80 },
          { bucket: "+1%~+3%", count: 70 },
          { bucket: "+3%~+5%", count: 30 },
          { bucket: "+5%~+7%", count: 12 },
          { bucket: "≥+7%", count: 5 },
        ],
        up: 117,
        down: 60,
        flat: 80,
      },
      industries: groups.map((group, index) => ({
        industry: group.industry,
        changePercent: 0.01 * (index + 1),
        nodes: group.nodes.length,
        leader: { symbol: "600519.SH", name: "贵州茅台", changePercent: 0.031 },
      })),
      total: groups.reduce((sum, group) => sum + group.nodes.length, 0),
    },
  };
}

function node(index: number) {
  return {
    symbol: `60${String(index).padStart(4, "0")}.SH`,
    name: `Stock ${index}`,
    price: 10 + index,
    changePercent: 0.01,
    amount: 1_000 + index,
  };
}

describe("parseMarketMap", () => {
  it("parses a whole-market payload and exposes groups, breadth and ranking", () => {
    const payload = mapPayload(
      Array.from({ length: 31 }, (_, index) => ({
        industry: `Industry ${index}`,
        nodes: Array.from({ length: 10 }, (_, nodeIndex) => node(index * 10 + nodeIndex)),
      })),
    );
    const parsed = parseMarketMap(payload);
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") return;
    expect(parsed.data.groups).toHaveLength(31);
    expect(parsed.data.groups[0]?.nodes).toHaveLength(10);
    expect(parsed.data.total).toBe(310);
    expect(parsed.data.breadth.bins).toHaveLength(9);
    expect(parsed.data.breadth.up).toBe(117);
    expect(parsed.data.industries[0]?.leader?.symbol).toBe("600519.SH");
    expect(parsed.data.groups[0]?.nodes[0]?.amount).toBe(1_000);
    expect(parsed.data.source).toBe("stored");
  });

  it("degrades malformed payloads to unavailable instead of throwing", () => {
    expect(parseMarketMap(null).status).toBe("unavailable");
    expect(parseMarketMap({ status: "weird" }).status).toBe("unavailable");
    expect(parseMarketMap({ status: "unavailable", note: "sync pending" })).toEqual({
      status: "unavailable",
      note: "sync pending",
    });
    const emptyGroups = parseMarketMap({
      status: "ok",
      data: { groups: [{ industry: "Banks", nodes: [] }], industries: [] },
    });
    expect(emptyGroups.status).toBe("unavailable");
  });

  it("drops a malformed node or group without failing the map", () => {
    const parsed = parseMarketMap({
      status: "ok",
      data: {
        asOf: "2026-12-05",
        source: "stored",
        groups: [
          {
            industry: "Banks",
            nodes: [
              { symbol: "600036.SH", name: "CMB", price: 42, changePercent: 0.01 },
              { symbol: "bad", changePercent: 0.01 },
              null,
            ],
          },
          { industry: "", nodes: [node(1)] },
        ],
        breadth: { bins: [], up: 1, down: 2, flat: 3 },
        industries: [{ industry: "Banks", changePercent: 0.01 }],
        total: 1,
      },
    });
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") return;
    expect(parsed.data.groups).toHaveLength(1);
    expect(parsed.data.groups[0]?.nodes).toHaveLength(1);
    expect(parsed.data.groups[0]?.nodes[0]?.amount).toBeNull();
    expect(parsed.data.industries[0]?.nodeCount).toBe(0);
    expect(parsed.data.industries[0]?.leader).toBeNull();
  });
});
