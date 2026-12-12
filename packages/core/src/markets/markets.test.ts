import { describe, expect, it } from "vitest";
import {
  getMarketDefinition,
  getMarketSessionStatus,
  isMarketTradingDay,
  marketRegistry,
  marketTradingDays,
  zonedTimeToUtc,
} from "./index";

const at = (iso: string) => new Date(iso);

describe("market modules", () => {
  it("registers A-shares first and exposes a unique instrument universe", () => {
    const modules = marketRegistry.list();
    expect(modules[0]?.definition.id).toBe("cn");
    expect(modules.map((module) => module.definition.id)).toEqual(["cn", "us", "hk", "crypto"]);

    const symbols = marketRegistry.symbols();
    expect(new Set(symbols).size).toBe(symbols.length);
    expect(marketRegistry.instruments("cn").length).toBeGreaterThan(20);
    expect(marketRegistry.findInstrument("600519.SH")).toMatchObject({
      market: "cn",
      board: "主板",
      lotSize: 100,
      priceLimitPct: 0.1,
    });
    expect(marketRegistry.findInstrument("688981.SH")?.priceLimitPct).toBe(0.2);
    expect(marketRegistry.findInstrument("300750.SZ")?.priceLimitPct).toBe(0.2);
  });

  it("applies A-share weekends and exchange holidays", () => {
    const cn = getMarketDefinition("cn");
    expect(isMarketTradingDay(at("2024-09-30T00:00:00Z"), cn)).toBe(true);
    expect(isMarketTradingDay(at("2024-10-01T00:00:00Z"), cn)).toBe(false);
    expect(isMarketTradingDay(at("2024-10-05T00:00:00Z"), cn)).toBe(false);
    expect(isMarketTradingDay(at("2024-09-28T00:00:00Z"), cn)).toBe(false);

    const days = marketTradingDays(at("2024-09-30T00:00:00Z"), at("2024-10-08T00:00:00Z"), cn).map(
      (day) => day.toISOString().slice(0, 10),
    );
    expect(days).toEqual(["2024-09-30", "2024-10-08"]);
  });

  it("converts local session times to UTC", () => {
    expect(zonedTimeToUtc("2024-09-30", 9 * 60 + 30, "Asia/Shanghai").toISOString()).toBe(
      "2024-09-30T01:30:00.000Z",
    );
    expect(zonedTimeToUtc("2024-09-30", 9 * 60 + 30, "America/New_York").toISOString()).toBe(
      "2024-09-30T13:30:00.000Z",
    );
  });

  it("describes A-share pre-open, morning, lunch, close and holidays", () => {
    expect(getMarketSessionStatus("cn", at("2024-09-30T00:30:00Z")).status).toBe("pre");
    expect(getMarketSessionStatus("cn", at("2024-09-30T02:00:00Z")).status).toBe("open");
    const lunch = getMarketSessionStatus("cn", at("2024-09-30T04:00:00Z"));
    expect(lunch.status).toBe("closed");
    expect(lunch.label).toContain("lunch");
    expect(getMarketSessionStatus("cn", at("2024-09-30T07:30:00Z")).status).toBe("post");
    expect(getMarketSessionStatus("cn", at("2024-10-01T02:00:00Z")).status).toBe("closed");
  });

  it("keeps crypto open around the clock and honors US daylight time", () => {
    expect(getMarketSessionStatus("crypto", at("2024-10-01T02:00:00Z")).status).toBe("open");
    expect(getMarketSessionStatus("us", at("2024-09-30T14:00:00Z")).status).toBe("open");
    expect(getMarketSessionStatus("us", at("2024-09-30T12:00:00Z")).status).toBe("pre");
  });
});
