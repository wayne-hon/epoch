import { describe, expect, it } from "vitest";
import { classifyCapability } from "./data-coverage";

describe("classifyCapability", () => {
  it("reads the market suffix", () => {
    expect(classifyCapability("equity.daily.cn").markets).toEqual(["cn"]);
    expect(classifyCapability("quote.snapshot.cn").markets).toEqual(["cn"]);
    expect(classifyCapability("index.daily.cn").markets).toEqual(["cn"]);
    expect(classifyCapability("crypto.quote").markets).toEqual(["crypto"]);
  });

  it("expands the hk-us bundle", () => {
    expect(classifyCapability("equity.daily.hk-us").markets.sort()).toEqual(["hk", "us"]);
  });

  it("maps the capability prefix to an asset class", () => {
    expect(classifyCapability("equity.daily.cn").asset).toBe("equity");
    expect(classifyCapability("index.daily.cn").asset).toBe("index");
    expect(classifyCapability("quote.snapshot.cn").asset).toBe("equity");
    expect(classifyCapability("market.tips.cn").asset).toBeNull();
  });
});
