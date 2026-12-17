import { skillTools } from "@epoch/agent/capabilities";
import { createDatabase, schema } from "@epoch/db";
import { expect, it } from "vitest";
import { auctionLandscape, leadership, opening } from "./dragon";
import { builtinPreset } from "./presets";
import { themeRotation } from "./theme-rotation";

it("does not call a relative share gain fresh demand when the whole basket contracts", () => {
  const member = (symbol: string, before: number, after: number) => ({
    symbol,
    history: [before, before, 9999, after, after].map((activity, i) => ({
      date: String(i),
      activity,
      ret: 0.01,
    })),
  });
  const result = themeRotation([member("a", 60, 5), member("b", 30, 25), member("c", 10, 10)], 3);
  expect(result).toMatchObject({
    status: "observed",
    previous: { top: "a" },
    recent: { top: "b" },
    changed: true,
    risingTogether: 0,
  });
  if (result.status !== "observed") throw new Error("No comparison");
  expect(result.basketActivityChange).toBeCloseTo(-0.6);
  expect(result.rows[0]?.shift).toBeCloseTo(0.325);
  expect(result.rows[0]?.activityChange).toBeLessThan(0);
});

it("freezes prior groups, includes ties, and never fills missing live feedback from stored rows", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    source: i === 9 ? "stored" : "quote.all.cn",
    gap: i < 2 ? 0.01 : -0.02,
    sector: "test",
    floatTurnover: null,
    history: [
      {
        ret: Math.min(i, 7) / 100,
        close: 10,
        date: "2026-12-14",
        price: null,
        volume: null,
        gap: null,
      },
    ],
  }));
  expect(auctionLandscape(rows)).toMatchObject({
    market: { members: 10, observed: 9, up: 2, down: 7 },
    priorTop: { members: 3, observed: 2, medianGap: -0.02 },
    priorBottom: { members: 2, observed: 2, medianGap: 0.01 },
    industryProxy: { eligibleGroups: 1 },
  });
  expect(auctionLandscape(rows.map((r) => ({ ...r, history: [] })))?.priorTop).toBeNull();
  expect(auctionLandscape(rows.map((r) => ({ ...r, gap: null })))).toBeNull();
});

it("carries the same research dependencies into any mode selecting the skill", () => {
  expect(skillTools(builtinPreset("dragon")!.skills)).toEqual(
    expect.arrayContaining([
      "scan_opening_auction",
      "find_theme_leaders",
      "review_limit_ladder",
      "compare_intraday_event",
      "search_knowledge",
    ]),
  );
});

it("rejects stale and post-open data and normalizes by float size", async () => {
  const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  try {
    const date = "2026-12-14";
    const now = Date.parse(`${date}T09:25:20+08:00`);
    const symbols = ["600519.SH", "600000.SH", "000001.SZ"];
    await handle.db.insert(schema.instruments).values(
      symbols.map((symbol) => ({
        id: symbol,
        symbol,
        name: symbol,
        exchange: "CN",
        market: "cn",
        assetClass: "equity" as const,
        currency: "CNY",
      })),
    );
    let calls = 0;
    const read = async () => {
      calls++;
      return {
        quotes: symbols.map((symbol, k) => ({
          symbol,
          price: 10,
          prevClose: 9,
          volume: 1000,
          amount: 10000,
          floatMarketCap: k === 0 ? 100000 : 1000000,
          time: k === 2 ? "2026-12-11T09:25:01+08:00" : "2026-12-14T09:25:01+08:00",
        })),
      };
    };
    expect((await opening(handle.db, date, now - 21000, read)).status).toBe("not_ready");
    expect((await opening(handle.db, date, now + 280000, read)).covered).toBe(0);
    const scan = await opening(handle.db, date, now, read);
    expect(calls).toBe(1);
    expect(scan.covered).toBe(2);
    expect(scan.rows.find((r) => r.symbol === symbols[0])?.floatTurnover).toBe(0.1);
    expect(scan.rows.find((r) => r.symbol === symbols[1])?.floatTurnover).toBe(0.01);
    expect(scan.rows.every((r) => r.volumeMultiple === null)).toBe(true);
    const rows = scan.rows.map((r, i) => ({
      ...r,
      history: r.history.map((h, j) => ({
        ...h,
        ret: j === 0 ? (i === 0 ? 0.04 : -0.01) : j < 3 ? 0.05 : -0.01,
      })),
    }));
    expect(leadership(rows).leaders[0]?.leadSessions).toBe(1);
    expect(leadership(rows.slice(0, 2)).leaders).toHaveLength(0);
  } finally {
    await handle.close();
  }
});

it("retains the original broker print, amount and observation time on later tape enrichment", async () => {
  const { storeBrokerOpening, upsertAuctionPrints } = await import("@epoch/db");
  const h = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  try {
    const date = "2026-12-17";
    const now = Date.parse(`${date}T09:28:08+08:00`);
    await h.db.insert(schema.instruments).values({
      id: "a",
      symbol: "000001.SZ",
      name: "A",
      exchange: "CN",
      market: "cn",
      assetClass: "equity",
      currency: "CNY",
    });
    const r = {
      dm: "000001",
      t: `${date} 09:25:00`,
      p: 10,
      h: 10,
      l: 10,
      o: 10,
      pv: 1201,
      yc: 9.8,
      cje: 12000,
    };
    const book = [r, { ...r, dm: "000002" }];
    expect(await storeBrokerOpening(h.db, book, date, now)).toEqual({
      universe: 1,
      observed: 1,
      written: 1,
    });
    expect((await storeBrokerOpening(h.db, book, date, now + 1)).written).toBe(0);
    await upsertAuctionPrints(h.db, [
      {
        instrumentId: "a",
        price: 10,
        volume: 1200,
        session: "open",
        date,
        time: "09:25:00",
        source: "biying",
        curve: "[]",
      },
    ]);
    const scan = await opening(h.db, date, now + 300000, async () => {
      throw Error("not live");
    });
    expect(scan.rows[0]).toMatchObject({
      amountCny: 12000,
      volume: 1201,
      source: "biying.broker",
      capturedAt: new Date(now).toISOString(),
    });
    expect(scan.rows[0]?.gap).toBeCloseTo(10 / 9.8 - 1);
  } finally {
    await h.close();
  }
});
