import { reportSchema } from "@epoch/agent/report";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { configureOverviewDatasourceClient } from "../services/market";
import { attentionTool, compareWindows } from "./attention";
import { flowTool } from "./flow";
import { sessionsThrough } from "./short-term";

const date = "2026-12-14",
  next = "2026-12-15",
  prior = "2026-12-11";
const clock = (day: string, time = "15:10") =>
  vi.spyOn(Date, "now").mockReturnValue(+new Date(`${day}T${time}:00+08:00`));
const ctx = { sessionId: "test", toolCallId: "x", onUpdate: () => {} };

it("separates fading breadth from persistent spikes and never fills a missing window with older days", () => {
  const rows = Array.from({ length: 7 }, (_, i) => {
    const group = {
      n: 10,
      strong: 3,
      weak: i < 4 ? 0 : 3,
      up: i < 4 ? 8 : 2,
      median: 0,
      follow: { strong: 3, observed: 0, positive: 0, negative: 0, median: null },
    };
    const control = { ...group, strong: 1, weak: 1, up: 5 };
    return {
      anchorReturn: 0.01,
      group,
      control,
      small: group,
      large: control,
      event: {
        date: `day${i}`,
        paired: 10,
        group,
        control,
        medianSpread: i < 4 ? 0.02 : -0.01,
        outperforming: 5,
      },
    };
  });
  expect(compareWindows(rows)).toMatchObject({
    status: "comparable",
    width: 3,
    prior: { from: "day1", breadthEdge: 0.3 },
    recent: { from: "day4", breadthEdge: -0.3 },
    change: { strongShareEdge: 0, breadthEdge: -0.6 },
  });
  rows[2]!.event.paired = 2;
  expect(compareWindows(rows)).toMatchObject({
    status: "insufficient_windows",
    change: null,
    prior: { usable: 2 },
  });
});
const symbol = (n: number) => `60000${n}.SH`;
const anchor = symbol(0);
const names = [
  "九阳",
  "正阳",
  "海洋",
  "羊一",
  "同组外甲",
  "同组外乙",
  "同组外丙",
  "同组外丁",
  "ST羊",
  "羊缺",
];
let handle: DatabaseHandle;
beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await handle.db.insert(schema.instruments).values(
    names.map((name, i) => ({
      id: symbol(i),
      symbol: symbol(i),
      name,
      assetClass: "equity" as const,
      market: "cn",
      currency: "CNY",
      board: "main",
      exchange: "CN",
      priceLimitPct: 0.1,
      sharesOutstanding: 1000 + i,
    })),
  );
  const days = [...sessionsThrough(date, 6), next];
  await handle.db.insert(schema.candles).values(
    names.flatMap((_, i) =>
      days.flatMap((day) => {
        if ((i === 9 && day === prior) || (i === 2 && day === next)) return [];
        const ts = new Date(`${day}T15:00:00+08:00`);
        const close = day === date ? [9, 10.5, 10.6, 9.4, 10, 10, 10, 10, 10, 10][i]! : 10;
        return [
          {
            instrumentId: symbol(i),
            interval: "1d" as const,
            ts,
            ingestedAt: ts,
            open: 10,
            close,
            high: 11,
            low: 9,
            volume: 100,
          },
        ];
      }),
    ),
  );
});
afterAll(async () => handle.close());
afterEach(() => {
  vi.restoreAllMocks();
  configureOverviewDatasourceClient(null);
});

async function attention(group: unknown, limit = 10) {
  const tool = attentionTool(handle.db);
  const result = await tool.execute(tool.parameters.parse({ group, anchor, date, limit }), ctx);
  const report = (result.details as { report?: unknown }).report;
  if (report) expect(reportSchema.parse(report).blocks.length).toBeGreaterThanOrEqual(2);
  return JSON.parse(result.content);
}

it("tests independent name diffusion without the anchor, mismatched ST or missing-size members, against unique controls", async () => {
  const group = { kind: "name", tokens: ["阳", "洋", "羊"] };
  clock(date);
  const original = await attention(group);
  expect(original).toMatchObject({
    members: 5,
    matched: 3,
    unmatched: [symbol(8), symbol(9)],
    followUp: null,
    status: "retrospective",
  });
  expect(original.timeline.at(-1)).toMatchObject({
    paired: 3,
    group: { strong: 2, weak: 1 },
    control: { strong: 0, weak: 0 },
    outperforming: 2,
  });
  expect(original.rolling).toMatchObject({
    requested: 5,
    usable: 5,
    moreStrongDays: 1,
    group: { strong: 2, weak: 1, strongNextObserved: 0 },
  });
  const peers = original.rows.filter((r: { control: string | null }) => r.control);
  expect(new Set(peers.map((r: { control: string }) => r.control)).size).toBe(3);
  expect(peers.map((r: { symbol: string }) => r.symbol)).not.toContain(anchor);
  expect(peers[0].independentUp).toBe(1);
  clock(next);
  const later = await attention(group, 2);
  expect(later.rolling.group.strongNextObserved).toBe(1);
  expect(later.timeline).toEqual(original.timeline);
  expect(later.strongFollowUp.group).toMatchObject({ strong: 2, observed: 1, negative: 1 });
  expect(later.rows).toHaveLength(2);
  expect(later.rows.at(-1).change).toBeLessThan(0);
});

it("requires a sourced geography, no regex expansion, no live close or silent date fallback", async () => {
  const group = { kind: "region", symbols: [anchor, symbol(1)] };
  clock(date, "09:25");
  await expect(attention(group)).rejects.toThrow();
  expect((await attention({ ...group, evidence: "map" })).status).toBe("not_closed_session");
  clock(date);
  expect((await attention({ ...group, evidence: "map" })).status).toBe("insufficient_pairs");
  expect((await attention({ kind: "name", tokens: [".*"] })).members).toBe(0);
});

const sides = (buy: number, sell: number) => ({ buy, sell });
const flow = {
  date,
  active: sides(70, 30),
  buckets: {
    superLarge: sides(3, 5),
    large: sides(7, 15),
    medium: sides(30, 5),
    small: sides(30, 5),
  },
};
it("keeps negative large orders when aggregate pressure is positive, never includes duplicated, inconsistent or future rows", async () => {
  clock(date);
  const tool = flowTool();
  const run = vi.fn(async () => ({
    data: {
      symbol: "600000",
      rows: [
        flow,
        { ...flow, date: prior },
        { ...flow, date: prior },
        { ...flow, date: next },
        { ...flow, date: "2026-12-10", active: sides(10, 50) },
      ],
    },
  }));
  configureOverviewDatasourceClient({ run });
  const result = await tool.execute(tool.parameters.parse({ symbol: anchor, sessions: 3 }), ctx);
  expect(JSON.parse(result.content)).toMatchObject({
    status: "partial",
    positiveDays: 1,
    largePositiveDays: 0,
    weightedPressure: 0.4,
    missing: ["2026-12-10", prior],
    rows: [{ date, pressure: 0.4, largePressure: -0.1, activeDelta: 40, largeDelta: -10 }],
  });
  expect(reportSchema.safeParse((result.details as { report: unknown }).report).success).toBe(true);
  clock(date, "09:25");
  expect(
    JSON.parse((await tool.execute(tool.parameters.parse({ symbol: anchor, date }), ctx)).content)
      .status,
  ).toBe("not_closed_session");
  expect(run).toHaveBeenCalledTimes(1);
});

it("does not substitute missing feed data or expose upstream error text", async () => {
  clock(date);
  const tool = flowTool();
  const run = vi
    .fn()
    .mockResolvedValueOnce({ data: { symbol: symbol(3), rows: [flow] } })
    .mockRejectedValueOnce(new Error("upstream detail"));
  configureOverviewDatasourceClient({ run });
  for (const status of ["misaligned", "unavailable"]) {
    const out = await tool.execute(tool.parameters.parse({ symbol: anchor }), ctx);
    expect(JSON.parse(out.content).status).toBe(status);
    expect(out.content).not.toContain("upstream detail");
  }
});
