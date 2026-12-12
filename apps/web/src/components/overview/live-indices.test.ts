import type { InstrumentSummary } from "@epoch/core";
import { describe, expect, it } from "vitest";
import {
  formatQuoteClock,
  freshestQuoteTime,
  indexBadgeState,
  indexStripBadge,
  mergeIndexQuotes,
  parseOverviewLive,
  quoteAgeMs,
} from "./live-indices";

/** `now` for every badge test: 10:30:00 Asia/Shanghai on a regular Monday. */
const NOW = new Date("2024-09-30T02:30:00Z");
const LIVE = { live: true };
const CLOSED = { live: false };

function instrument(
  symbol: string,
  price: number,
  updatedAt = "2024-09-30T02:00:00Z",
): InstrumentSummary {
  return {
    id: "00000000-0000-4000-8000-000000000000",
    symbol,
    name: `${symbol} name`,
    market: "cn",
    exchange: symbol.endsWith(".SH") ? "SSE" : "SZSE",
    board: null,
    currency: "CNY",
    assetClass: "index",
    sector: null,
    country: "CN",
    sharesOutstanding: null,
    lotSize: 100,
    priceLimitPct: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    quote: {
      price,
      previousClose: price - 1,
      change: 1,
      changePercent: 0.01,
      dayHigh: price + 1,
      dayLow: price - 2,
      volume: 1_000,
      updatedAt,
    },
    sparkline: [price - 2, price - 1, price],
  };
}

const INDICES = [
  instrument("000001.SH", 3_000),
  instrument("399001.SZ", 9_000),
  instrument("399006.SZ", 1_800),
];

describe("formatQuoteClock", () => {
  it("keeps a bare exchange clock, padding the seconds", () => {
    expect(formatQuoteClock("14:32:10")).toBe("14:32:10");
    expect(formatQuoteClock("14:32")).toBe("14:32:00");
  });

  it("uses the printed wall clock of an ISO instant with a numeric offset", () => {
    expect(formatQuoteClock("2024-09-30T14:32:10+08:00")).toBe("14:32:10");
    expect(formatQuoteClock("2024-09-30T14:32:10-05:00")).toBe("14:32:10");
    expect(formatQuoteClock("2024-09-30T14:32+08:00")).toBe("14:32:00");
  });

  it("returns null when the caller must format the instant in its own locale", () => {
    // A UTC instant carries no exchange clock, so the UI formats it instead.
    expect(formatQuoteClock("2024-09-30T06:32:10Z")).toBeNull();
    expect(formatQuoteClock(null)).toBeNull();
    expect(formatQuoteClock("")).toBeNull();
    expect(formatQuoteClock("not a time")).toBeNull();
  });
});

describe("quoteAgeMs", () => {
  it("ages an ISO instant against the evaluation clock", () => {
    expect(quoteAgeMs("2024-09-30T02:29:30Z", NOW)).toBe(30_000);
    // 10:29:30 +08:00 is the same instant as 02:29:30Z.
    expect(quoteAgeMs("2024-09-30T10:29:30+08:00", NOW)).toBe(30_000);
  });

  it("never ages a bare clock: it carries no date", () => {
    expect(quoteAgeMs("14:32:10", NOW)).toBeNull();
    expect(quoteAgeMs(null, NOW)).toBeNull();
  });
});

describe("parseOverviewLive", () => {
  it("reads the freshness block the overview endpoint adds", () => {
    expect(
      parseOverviewLive({
        live: {
          indices: "cached",
          asOf: "2024-09-30T02:00:00Z",
          staleSymbols: ["399006.SZ", 42, "000001.SH"],
        },
      }),
    ).toEqual({
      indices: "cached",
      asOf: "2024-09-30T02:00:00Z",
      staleSymbols: ["399006.SZ", "000001.SH"],
    });
  });

  it("tolerates an older API that sends no live block", () => {
    expect(parseOverviewLive({ asOf: "2024-09-30T02:00:00Z" })).toBeNull();
    expect(parseOverviewLive(null)).toBeNull();
    expect(parseOverviewLive({ live: { indices: "open" } })).toBeNull();
  });
});

describe("mergeIndexQuotes", () => {
  it("overwrites the overview price with a clocked realtime quote", () => {
    const rows = mergeIndexQuotes(INDICES, [
      {
        symbol: "000001.SH",
        price: 3_050,
        prevClose: 3_000,
        change: 50,
        changePercent: 50 / 3_000,
        time: "2024-09-30T10:29:58+08:00",
      },
    ]);

    expect(rows).toHaveLength(3);
    expect(rows[0]?.instrument.quote.price).toBe(3_050);
    expect(rows[0]?.instrument.quote.changePercent).toBeCloseTo(50 / 3_000);
    expect(rows[0]?.source).toBe("live");
    expect(rows[0]?.time).toBe("2024-09-30T10:29:58+08:00");
  });

  it("marks a quote without a print clock as cached", () => {
    const rows = mergeIndexQuotes(INDICES, [{ symbol: "000001.SH", price: 3_050 }]);
    expect(rows[0]?.instrument.quote.price).toBe(3_050);
    expect(rows[0]?.source).toBe("cached");
    // The overview clock is still shown, as the last known print.
    expect(rows[0]?.time).toBe("2024-09-30T02:00:00Z");
  });

  it("keeps unanswered rows on the overview numbers as cached", () => {
    const rows = mergeIndexQuotes(INDICES, []);
    expect(rows.map((row) => row.source)).toEqual(["cached", "cached", "cached"]);
    expect(rows[1]?.instrument.quote.price).toBe(9_000);
  });

  it("trusts the API's own live flag for overview-overwritten rows", () => {
    const rows = mergeIndexQuotes(INDICES, [], {
      indices: "live",
      asOf: "2024-09-30T02:29:00Z",
      staleSymbols: [],
    });
    expect(rows.map((row) => row.source)).toEqual(["live", "live", "live"]);
    expect(rows[0]?.time).toBe("2024-09-30T02:29:00Z");
  });

  it("drops every row to cached when the API says the indices are cached", () => {
    const rows = mergeIndexQuotes(INDICES, [], {
      indices: "cached",
      asOf: "2024-09-30T02:00:00Z",
      staleSymbols: [],
    });
    expect(rows.every((row) => row.source === "cached")).toBe(true);
  });

  it("downgrades a symbol the API flagged as stale", () => {
    const rows = mergeIndexQuotes(
      INDICES,
      [{ symbol: "399006.SZ", price: 1_850, time: "2024-09-30T02:29:58Z" }],
      { indices: "live", asOf: null, staleSymbols: ["399006.SZ"] },
    );
    expect(rows[2]?.source).toBe("cached");
  });

  it("prefers a clocked feed quote over a cached overview flag", () => {
    const rows = mergeIndexQuotes(
      INDICES,
      [{ symbol: "000001.SH", price: 3_050, time: "2024-09-30T02:29:58Z" }],
      { indices: "cached", asOf: null, staleSymbols: [] },
    );
    // The overview says its indices are cached, but this row came fresh from
    // the dedicated feed, so only the rows *without* a feed quote stay cached.
    expect(rows[0]?.source).toBe("live");
    expect(rows[1]?.source).toBe("cached");
  });

  it("ignores quotes for symbols outside the strip and keeps the display order", () => {
    const rows = mergeIndexQuotes(INDICES, [{ symbol: "000300.SH", price: 3_900 }]);
    expect(rows.map((row) => row.instrument.symbol)).toEqual([
      "000001.SH",
      "399001.SZ",
      "399006.SZ",
    ]);
  });
});

describe("indexBadgeState", () => {
  it("is live for a fresh clocked row inside the session", () => {
    expect(
      indexBadgeState({ session: LIVE, source: "live", time: "2024-09-30T02:29:30Z", now: NOW }),
    ).toEqual({ tone: "live", ageMs: 30_000 });
  });

  it("turns delayed once the print is older than 60 s", () => {
    expect(
      indexBadgeState({ session: LIVE, source: "live", time: "2024-09-30T02:29:00Z", now: NOW }),
    ).toEqual({ tone: "live", ageMs: 60_000 });
    expect(
      indexBadgeState({ session: LIVE, source: "live", time: "2024-09-30T02:28:59Z", now: NOW }),
    ).toEqual({ tone: "delayed", ageMs: 61_000 });
  });

  it("is always closed outside the session, however fresh the print looks", () => {
    expect(
      indexBadgeState({ session: CLOSED, source: "live", time: "2024-09-30T02:29:59Z", now: NOW }),
    ).toEqual({ tone: "closed", ageMs: 1_000 });
  });

  it("never claims realtime for cached rows or rows without a print clock", () => {
    expect(
      indexBadgeState({ session: LIVE, source: "cached", time: "2024-09-30T02:29:30Z", now: NOW }),
    ).toEqual({ tone: "cached", ageMs: 30_000 });
    expect(indexBadgeState({ session: LIVE, source: "live", time: null, now: NOW })).toEqual({
      tone: "cached",
      ageMs: null,
    });
  });

  it("honours the overview freshness flag when it is all the caller has", () => {
    expect(
      indexBadgeState({
        session: LIVE,
        source: "live",
        time: "2024-09-30T02:29:30Z",
        overviewLive: "cached",
        now: NOW,
      }).tone,
    ).toBe("cached");
    expect(
      indexBadgeState({
        session: LIVE,
        source: "live",
        time: "2024-09-30T02:29:30Z",
        overviewLive: "missing",
        now: NOW,
      }).tone,
    ).toBe("cached");
  });
});

describe("freshestQuoteTime", () => {
  it("picks the newest printable row clock", () => {
    const rows = mergeIndexQuotes(INDICES, [
      { symbol: "000001.SH", price: 3_050, time: "2024-09-30T02:28:00Z" },
      { symbol: "399001.SZ", price: 9_050, time: "2024-09-30T02:29:30Z" },
    ]);
    expect(freshestQuoteTime(rows)).toBe("2024-09-30T02:29:30Z");
  });

  it("is null when no row carries a time", () => {
    expect(freshestQuoteTime([])).toBeNull();
  });
});

describe("indexStripBadge", () => {
  it("stays live only when every index is realtime", () => {
    const liveRows = mergeIndexQuotes(
      INDICES,
      INDICES.map((row) => ({
        symbol: row.symbol,
        price: row.quote.price,
        time: "2024-09-30T02:29:30Z",
      })),
    );
    expect(indexStripBadge(liveRows, { session: LIVE, now: NOW })?.tone).toBe("live");
  });

  it("downgrades the whole strip when one index is cached", () => {
    const rows = mergeIndexQuotes(INDICES, [
      { symbol: "000001.SH", price: 3_050, time: "2024-09-30T02:29:30Z" },
      { symbol: "399001.SZ", price: 9_050, time: "2024-09-30T02:29:30Z" },
    ]);
    expect(indexStripBadge(rows, { session: LIVE, now: NOW })?.tone).toBe("cached");
  });

  it("is closed outside the session and null before the calendar is known", () => {
    const rows = mergeIndexQuotes(INDICES, []);
    expect(indexStripBadge(rows, { session: CLOSED, now: NOW })?.tone).toBe("closed");
    expect(indexStripBadge(rows, { session: null, now: NOW })).toBeNull();
  });

  it("ages the badge on the freshest print, so one dead symbol does not hide a fresh strip", () => {
    const rows = mergeIndexQuotes(INDICES, [
      { symbol: "000001.SH", price: 3_050, time: "2024-09-30T02:00:00Z" },
      { symbol: "399001.SZ", price: 9_050, time: "2024-09-30T02:29:30Z" },
      { symbol: "399006.SZ", price: 1_850, time: "2024-09-30T02:29:30Z" },
    ]);
    expect(indexStripBadge(rows, { session: LIVE, now: NOW })?.tone).toBe("live");
  });
});
