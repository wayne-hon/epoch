import { describe, expect, it } from "vitest";
import { defaultLocale, normalizeLocale } from "@/lib/i18n/config";
import {
  agentStatusKey,
  assetClassLabelKey,
  isKnownMarket,
  marketLabelKey,
} from "@/lib/i18n/labels";
import { defaultTheme, normalizeTheme } from "@/lib/theme/config";

describe("i18n dynamic keys", () => {
  it("resolves known market and asset class keys", () => {
    expect(marketLabelKey("cn")).toBe("market.cn");
    expect(marketLabelKey("crypto")).toBe("market.crypto");
    expect(marketLabelKey("sg")).toBe("market.label");
    expect(assetClassLabelKey("etf")).toBe("markets.filter.etf");
    expect(assetClassLabelKey("warrant")).toBe("markets.filter.all");
    expect(agentStatusKey("ready")).toBe("agent.ready");
    expect(agentStatusKey("weird")).toBe("agent.connecting");
  });

  it("validates market ids", () => {
    expect(isKnownMarket("cn")).toBe(true);
    expect(isKnownMarket("us")).toBe(true);
    expect(isKnownMarket("sg")).toBe(false);
  });
});

describe("preference config", () => {
  it("defaults and normalizes locales", () => {
    expect(defaultLocale).toBe("zh");
    expect(normalizeLocale(undefined)).toBe("zh");
    expect(normalizeLocale("fr")).toBe("zh");
    expect(normalizeLocale("en")).toBe("en");
  });

  it("defaults and normalizes themes", () => {
    expect(defaultTheme).toBe("system");
    expect(normalizeTheme("light")).toBe("light");
    expect(normalizeTheme("neon")).toBe("system");
  });
});
