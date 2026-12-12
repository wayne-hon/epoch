import { describe, expect, it } from "vitest";
import { AS_OF_PATTERN, asOfCutoffDay, parseAsOf, shortHash, todayIso } from "./as-of";

const TODAY = "2026-12-04";

describe("as-of date parsing", () => {
  it("treats an empty value as 'latest history'", () => {
    expect(parseAsOf("", TODAY)).toEqual({ ok: true, value: undefined });
    expect(parseAsOf("   ", TODAY)).toEqual({ ok: true, value: undefined });
  });

  it("accepts a past calendar day and today", () => {
    expect(parseAsOf("2026-12-03", TODAY)).toEqual({ ok: true, value: "2026-12-03" });
    expect(parseAsOf(TODAY, TODAY)).toEqual({ ok: true, value: TODAY });
    expect(parseAsOf(" 2026-01-02 ", TODAY)).toEqual({ ok: true, value: "2026-01-02" });
  });

  it("rejects malformed and impossible dates", () => {
    for (const raw of ["2026/12/03", "26-12-03", "2026-2-3", "2026-12-32", "2026-02-30", "x"]) {
      expect(parseAsOf(raw, TODAY), raw).toEqual({ ok: false, issue: "format" });
    }
  });

  it("rejects a future day: no snapshot can exist before the close", () => {
    expect(parseAsOf("2026-12-05", TODAY)).toEqual({ ok: false, issue: "future" });
    expect(parseAsOf("2027-01-01", TODAY)).toEqual({ ok: false, issue: "future" });
  });

  it("builds a local calendar day and matches the wire pattern", () => {
    const iso = todayIso(new Date(2026, 11, 4, 23, 30));
    expect(iso).toBe("2026-12-04");
    expect(AS_OF_PATTERN.test(iso)).toBe(true);
    expect(todayIso(new Date(2026, 0, 5))).toBe("2026-01-05");
  });
});

describe("snapshot hash display", () => {
  it("shortens a sha256 and keeps short values intact", () => {
    const hash = "ac037cca9ea349ab772cbc5fa8b901241ca2d1dda29c55a263bd2561e072aa26";
    expect(shortHash(hash)).toBe("ac037cca9ea3…");
    expect(shortHash(hash, 8)).toBe("ac037cca…");
    expect(shortHash("abc")).toBe("abc");
  });
});

describe("as-of cut-off display", () => {
  it("reduces the UTC end-of-day boundary to the pinned calendar day", () => {
    expect(asOfCutoffDay("2026-12-04T23:59:59.999Z")).toBe("2026-12-04");
    expect(asOfCutoffDay("2026-12-04T23:59:59Z")).toBe("2026-12-04");
  });

  it("leaves ordinary instants to the locale formatter", () => {
    expect(asOfCutoffDay("2026-12-04T09:30:00.000Z")).toBeNull();
    expect(asOfCutoffDay("2026-12-04")).toBeNull();
    expect(asOfCutoffDay("")).toBeNull();
  });
});
