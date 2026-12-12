import type { InstrumentSummary } from "@epoch/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isBatchComplete,
  isDocumentVisible,
  isLivePhase,
  LIVE_DELAY_THRESHOLD_MS,
  LIVE_INTERVALS,
  liveBadgeState,
  liveIntervalMs,
  liveSession,
  mergeLiveQuotes,
  mergeQuote,
  parseAsOf,
  parseQuotes,
  quoteChange,
  quotesAsOf,
  quotesBySymbol,
  subscribeVisibility,
  useDocumentVisible,
} from "./live";

/**
 * Fixed exchange instants (Asia/Shanghai is UTC+8 all year).
 *
 * 2024-09-30 is a regular Monday (2024-10-01..07 are the National Day holidays,
 * so 2024-10-01 exercises the "closed on a weekday" branch).
 */
const AT = {
  auction: new Date("2024-09-30T01:20:00Z"), // 09:20 — call auction, live
  earlyPre: new Date("2024-09-30T00:30:00Z"), // 08:30 — before the auction
  open: new Date("2024-09-30T02:00:00Z"), // 10:00
  lunch: new Date("2024-09-30T04:00:00Z"), // 12:00
  post: new Date("2024-09-30T07:30:00Z"), // 15:30
  holiday: new Date("2024-10-01T02:00:00Z"), // Tuesday, exchange holiday
  weekend: new Date("2024-10-05T02:00:00Z"), // Saturday
} as const;

describe("liveIntervalMs", () => {
  it("returns the per-widget cadence during continuous trading", () => {
    expect(liveIntervalMs("cn", "quote", AT.open)).toBe(2_000);
    expect(liveIntervalMs("cn", "depth", AT.open)).toBe(2_000);
    expect(liveIntervalMs("cn", "overview", AT.open)).toBe(5_000);
    expect(liveIntervalMs("cn", "index", AT.open)).toBe(5_000);
    expect(liveIntervalMs("cn", "intraday", AT.open)).toBe(15_000);
    expect(liveIntervalMs("cn", "minute-bars", AT.open)).toBe(30_000);
    expect(liveIntervalMs("cn", "boards", AT.open)).toBe(30_000);
    expect(liveIntervalMs("cn", "pools", AT.open)).toBe(30_000);
  });

  it("polls during the 09:15 call auction but not overnight", () => {
    expect(liveIntervalMs("cn", "quote", AT.auction)).toBe(LIVE_INTERVALS.quote);
    expect(liveIntervalMs("cn", "quote", AT.earlyPre)).toBe(false);
  });

  it("stops polling at lunch, after hours, on holidays and at weekends", () => {
    for (const at of [AT.lunch, AT.post, AT.holiday, AT.weekend]) {
      for (const kind of ["quote", "depth", "overview", "intraday", "minute-bars"] as const) {
        expect(liveIntervalMs("cn", kind, at), `${kind} at ${at.toISOString()}`).toBe(false);
      }
    }
  });

  it("keeps always-open markets live around the clock", () => {
    expect(liveIntervalMs("crypto", "quote", AT.weekend)).toBe(2_000);
  });

  it("reports the phase and local clock of the session", () => {
    const session = liveSession("cn", AT.open);
    expect(session.status).toBe("open");
    expect(session.live).toBe(true);
    expect(session.localTime).toBe("10:00");
    expect(session.nextEventAt).not.toBeNull();
  });

  it("treats the pre phase as live only from the auction onward", () => {
    expect(isLivePhase("pre", "09:14")).toBe(false);
    expect(isLivePhase("pre", "09:15")).toBe(true);
    expect(isLivePhase("open", "10:00")).toBe(true);
    expect(isLivePhase("post", "15:30")).toBe(false);
    expect(isLivePhase("closed", "12:00")).toBe(false);
  });
});

describe("liveBadgeState", () => {
  const now = AT.open;
  const liveSessionView = { live: true };
  const closedSession = { live: false };

  it("is live while the payload is fresh", () => {
    expect(liveBadgeState({ session: liveSessionView, asOf: now, now }).tone).toBe("live");
    const fresh = new Date(now.getTime() - 30_000).toISOString();
    expect(liveBadgeState({ session: liveSessionView, asOf: fresh, now }).tone).toBe("live");
  });

  it("turns into a warning once asOf is older than 60 s in session", () => {
    const stale = new Date(now.getTime() - LIVE_DELAY_THRESHOLD_MS - 1_000).toISOString();
    const state = liveBadgeState({ session: liveSessionView, asOf: stale, now });
    expect(state.tone).toBe("delayed");
    expect(state.staleMs).toBeGreaterThan(LIVE_DELAY_THRESHOLD_MS);
  });

  it("is closed outside the session even with an old snapshot", () => {
    const stale = new Date(now.getTime() - 3_600_000).toISOString();
    const state = liveBadgeState({ session: closedSession, asOf: stale, now });
    expect(state.tone).toBe("closed");
    expect(state.asOfMs).not.toBeNull();
  });

  it("falls back to live when no asOf is known yet", () => {
    const state = liveBadgeState({ session: liveSessionView, now });
    expect(state).toEqual({ tone: "live", asOfMs: null, staleMs: null });
  });

  it("ignores clock-only stamps because they cannot be aged", () => {
    expect(parseAsOf("14:30:00")).toBeNull();
    expect(liveBadgeState({ session: liveSessionView, asOf: "14:30:00", now }).tone).toBe("live");
  });
});

describe("parseAsOf", () => {
  it("accepts ISO strings, epoch milliseconds and Date instances", () => {
    expect(parseAsOf("2024-09-30T02:00:00.000Z")).toBe(AT.open.getTime());
    expect(parseAsOf(AT.open.getTime())).toBe(AT.open.getTime());
    expect(parseAsOf(AT.open)).toBe(AT.open.getTime());
  });

  it("rejects missing and unparseable values", () => {
    expect(parseAsOf(null)).toBeNull();
    expect(parseAsOf(undefined)).toBeNull();
    expect(parseAsOf(Number.NaN)).toBeNull();
    expect(parseAsOf("not-a-date")).toBeNull();
  });
});

describe("parseQuotes", () => {
  it("parses a well-formed batch payload and drops malformed rows", () => {
    const parsed = parseQuotes({
      status: "ok",
      data: {
        asOf: "2024-09-30T02:00:00.000Z",
        quotes: [
          {
            symbol: "600519.SH",
            price: 1500.5,
            prevClose: 1490,
            change: 10.5,
            changePercent: 0.007,
            volume: 12,
            time: "10:00:00",
          },
          { symbol: "000001.SH", price: 3000, prevClose: 2980, volume: 0 },
          { symbol: "BROKEN", price: 0 },
          { price: 10 },
        ],
      },
    });
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") return;
    expect(parsed.data.asOf).toBe("2024-09-30T02:00:00.000Z");
    expect(parsed.data.quotes).toHaveLength(2);
    expect(parsed.data.quotes[0]).toMatchObject({ symbol: "600519.SH", price: 1500.5 });
    expect(parsed.data.quotes[1]).toMatchObject({ symbol: "000001.SH", price: 3000 });
    expect(parsed.data.quotes[0]?.amount).toBeUndefined();
  });

  it("degrades to unavailable for a missing route, a bad envelope or garbage", () => {
    expect(parseQuotes({ status: "unavailable", note: "HTTP 404" })).toMatchObject({
      status: "unavailable",
      note: "HTTP 404",
    });
    expect(parseQuotes({ status: "ok", data: { quotes: "nope" } }).status).toBe("unavailable");
    expect(parseQuotes(null).status).toBe("unavailable");
    expect(parseQuotes("garbage").status).toBe("unavailable");
  });
});

describe("quote merging", () => {
  const instrument: InstrumentSummary = {
    id: "00000000-0000-4000-8000-000000000001",
    symbol: "600519.SH",
    name: "Kweichow Moutai",
    market: "cn",
    exchange: "SSE",
    board: "main",
    currency: "CNY",
    assetClass: "equity",
    sector: null,
    country: "CN",
    sharesOutstanding: null,
    lotSize: 100,
    priceLimitPct: 0.1,
    createdAt: "2024-01-01T00:00:00.000Z",
    quote: {
      price: 1500,
      previousClose: 1490,
      change: 10,
      changePercent: 10 / 1490,
      dayHigh: 1512,
      dayLow: 1488,
      volume: 1_000,
      updatedAt: "2024-09-30T01:59:00.000Z",
    },
    sparkline: [1, 2, 3],
  };

  it("computes the signed move from prevClose when the feed omits it", () => {
    expect(quoteChange({ symbol: "X", price: 110, prevClose: 100 })).toEqual({
      change: 10,
      changePercent: 0.1,
    });
    expect(quoteChange({ symbol: "X", price: 110, change: 9, changePercent: 0.09 })).toEqual({
      change: 9,
      changePercent: 0.09,
    });
    expect(quoteChange({ symbol: "X", price: 110 })).toEqual({ change: 0, changePercent: 0 });
  });

  it("overlays a batch quote without losing the fields it does not carry", () => {
    const merged = mergeQuote(instrument, {
      symbol: "600519.SH",
      price: 1520,
      prevClose: 1490,
      volume: 2_000,
    });
    expect(merged.quote.price).toBe(1520);
    expect(merged.quote.change).toBe(30);
    expect(merged.quote.changePercent).toBeCloseTo(30 / 1490);
    expect(merged.quote.volume).toBe(2_000);
    // Fields the batch contract does not carry stay from the original row.
    expect(merged.quote.dayHigh).toBe(1512);
    expect(merged.quote.dayLow).toBe(1488);
    expect(merged.name).toBe("Kweichow Moutai");
  });

  it("merges only matching symbols and preserves order", () => {
    const other = { ...instrument, symbol: "000001.SH", name: "SSE Composite" };
    const merged = mergeLiveQuotes(
      [instrument, other],
      [
        { symbol: "000001.SH", price: 3_100, prevClose: 3_000 },
        { symbol: "UNKNOWN", price: 1 },
      ],
    );
    expect(merged.map((row) => row.symbol)).toEqual(["600519.SH", "000001.SH"]);
    expect(merged[0]).toBe(instrument);
    expect(merged[1]?.quote.price).toBe(3_100);
  });

  it("indexes quotes by symbol", () => {
    const map = quotesBySymbol([
      { symbol: "A", price: 1 },
      { symbol: "B", price: 2 },
    ]);
    expect(map.get("B")?.price).toBe(2);
  });

  it("picks the freshest asOf for a region", () => {
    expect(
      quotesAsOf({ status: "ok", data: { quotes: [], asOf: "2024-09-30T02:00:00.000Z" } }, 1),
    ).toBe("2024-09-30T02:00:00.000Z");
    expect(quotesAsOf({ status: "unavailable", note: "HTTP 404" }, 42)).toBe(42);
    expect(quotesAsOf(undefined, undefined)).toBeNull();
  });

  it("prefers a per-row time over the envelope fetch instant", () => {
    const response = {
      status: "ok" as const,
      data: {
        asOf: "2024-09-30T02:00:05.000Z",
        quotes: [
          { symbol: "A", price: 1, time: "2024-09-30T01:59:00.000Z" },
          { symbol: "B", price: 2, time: "2024-09-30T01:59:30.000Z" },
        ],
      },
    };
    expect(quotesAsOf(response, null)).toBe(new Date("2024-09-30T01:59:30.000Z").getTime());
  });

  it("detects a partial batch so callers can fall back", () => {
    const partial = {
      status: "ok" as const,
      data: { quotes: [{ symbol: "600519.SH", price: 1 }] },
    };
    expect(isBatchComplete(partial, ["600519.SH"])).toBe(true);
    expect(isBatchComplete(partial, ["600519.SH", "000001.SH"])).toBe(false);
    expect(isBatchComplete({ status: "unavailable", note: "HTTP 404" }, ["600519.SH"])).toBe(false);
    expect(isBatchComplete(undefined, [])).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Document visibility                                                         */
/* -------------------------------------------------------------------------- */

type FakeDocument = {
  visibilityState: string;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  emit: () => void;
};

function installFakeDocument(initialState: "visible" | "hidden"): {
  fake: FakeDocument;
  restore: () => void;
} {
  const listeners = new Set<() => void>();
  const fake: FakeDocument = {
    visibilityState: initialState,
    addEventListener: (type, listener) => {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener: (type, listener) => {
      if (type === "visibilitychange") listeners.delete(listener);
    },
    emit: () => {
      for (const listener of [...listeners]) listener();
    },
  };
  const scope = globalThis as unknown as { document?: unknown };
  scope.document = fake;
  return {
    fake,
    restore: () => {
      delete scope.document;
    },
  };
}

afterEach(() => {
  delete (globalThis as unknown as { document?: unknown }).document;
});

describe("document visibility store", () => {
  it("reads the live document state", () => {
    const { fake, restore } = installFakeDocument("visible");
    expect(isDocumentVisible()).toBe(true);
    fake.visibilityState = "hidden";
    expect(isDocumentVisible()).toBe(false);
    restore();
    expect(isDocumentVisible()).toBe(true);
  });

  it("notifies subscribers when the tab is hidden or shown again", () => {
    const { fake, restore } = installFakeDocument("visible");
    const listener = vi.fn();
    const unsubscribe = subscribeVisibility(listener);
    fake.visibilityState = "hidden";
    fake.emit();
    expect(listener).toHaveBeenCalledTimes(1);
    fake.visibilityState = "visible";
    fake.emit();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    fake.emit();
    expect(listener).toHaveBeenCalledTimes(2);
    restore();
  });

  it("renders the SSR snapshot as visible (no hydration mismatch)", () => {
    function VisibilityProbe() {
      return createElement("span", null, String(useDocumentVisible()));
    }
    expect(renderToStaticMarkup(createElement(VisibilityProbe))).toBe("<span>true</span>");
  });
});
