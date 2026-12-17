import { expect, it, vi } from "vitest";
import { auditBiying, documentRoutes } from "../biying-docs";
import {
  createBiyingAllQuoteEndpoint,
  parseBiyingAllQuotes,
} from "../endpoints/cn.quote-all-biying";
import { createBiyingMoneyflowEndpoint } from "../endpoints/equity.moneyflow-biying";
import { createBiyingQuoteEndpoint } from "../endpoints/equity.quote-biying";
import { createBiyingTicksEndpoint, parseBiyingTicks } from "../endpoints/equity.ticks-biying";
import { executeEndpoint } from "../execute";
import { HostGovernor, resolveHostPolicy } from "../host-policy";
import { probeAll } from "../probe";
import { jsonResponse } from "./helpers";

const options = { apiKey: "test-only-credential" };
const ticks = createBiyingTicksEndpoint(options);
const flow = createBiyingMoneyflowEndpoint(options);
it("rejects index collisions before removing exchange suffixes", () => {
  for (const adapter of [ticks, flow, createBiyingQuoteEndpoint(options)]) {
    for (const code of ["000001.SH", "399001.SZ", "600519.SZ"])
      expect(adapter.params.safeParse({ symbol: code }).success).toBe(false);
    expect(adapter.params.safeParse({ symbol: "000001.SZ" }).success).toBe(true);
  }
});
const date = "2026-12-14",
  symbol = "000001.SZ";
const tape = [
  { d: date, t: "09:31:03", v: 100, p: 11, ts: 1 },
  { d: date, t: "09:30:01", v: 200, p: 10, ts: 2 },
  { d: date, t: "09:25:02", v: 400, p: 10, ts: 1 },
  { d: date, t: "09:23:00", v: 900, p: 11, ts: 0 },
  { d: date, t: "09:19:00", v: 1200, p: 12, ts: 0 },
];
it("matches public route boundaries without fetching or printing examples", () => {
  const links = documentRoutes(
    '<a data-api-id="1" data-api-url="https://api.biyingapi.com/hsrl/zbjy/{code}/{licence}" data-test-url="ignore"></a>',
  );
  expect(auditBiying([ticks, flow], links.values())).toMatchObject({
    matched: 1,
    unmatched: [flow.id],
  });
  expect(() => documentRoutes("unrelated html")).toThrow();
});
it("uses the archival path only when requested, sorts the reverse tape, and rejects mixed sessions", async () => {
  expect(ticks.buildRequest({ symbol, date }).url).toContain("/hsrl/zbjy/20261214/000001/");
  expect(ticks.buildRequest({ symbol }).url).toContain("/hsrl/zbjy/000001/");
  const result = await executeEndpoint(
    ticks,
    { symbol, date },
    { fetchImpl: async () => jsonResponse(tape) },
  );
  expect(result.data).toMatchObject({
    symbol,
    date,
    rows: [{ time: "09:30:01" }, { time: "09:31:03" }],
    auction: { open: { price: 10, volume: 400 }, openCurve: [{ volume: 1200 }, { volume: 900 }] },
  });
  expect(parseBiyingTicks(tape.slice(3)).auction.open).toBeUndefined();
  expect(() => parseBiyingTicks([...tape, tape[2]])).toThrow();
  expect(() => parseBiyingTicks([...tape, { ...tape[1], d: "2026-12-11" }])).toThrow();
  await expect(
    executeEndpoint(
      ticks,
      { symbol, date: "2026-12-11" },
      { fetchImpl: async () => jsonResponse(tape) },
    ),
  ).rejects.toMatchObject({ code: "decode_error" });
});
it("checks both observed lot scales against CNY turnover, and quarantines duplicate symbols", () => {
  const quote = {
    dm: "000001",
    v: 643914,
    p: 11.34,
    yc: 11.37,
    cje: 730375807.93,
    t: `${date} 15:10:00`,
  };
  const body = parseBiyingAllQuotes([
    quote,
    { ...quote, dm: "000002", v: 64.3914 },
    { ...quote, dm: "000003", v: 0 },
    { ...quote, dm: "000004" },
    { ...quote, dm: "000004" },
  ]);
  expect(body).toMatchObject({
    received: 5,
    skipped: 3,
    quotes: [{ volume: 64391400 }, { volume: 64391400 }],
  });
  expect(() => parseBiyingAllQuotes([{ ...quote, v: null }])).toThrow();
  const url = new URL(createBiyingAllQuoteEndpoint(options).buildRequest({}).url);
  expect(url.host).toBe("vip.biyingapi.com");
  expect(
    resolveHostPolicy(url.host, { overrides: { [url.host]: { minIntervalMs: 1 } } }).minIntervalMs,
  ).toBeGreaterThan(20000);
});
it("accepts timestamped flow dates and rejects duplicate dates, off-window data and oversized requests", async () => {
  const row: Record<string, unknown> = { t: `${date} 00:00:00`, zmbljcje: 4, zmsljcje: 4 };
  for (const side of ["b", "s"])
    for (const bucket of ["td", "dd", "zd", "xd"])
      for (const unit of ["cje", "cjl"]) row[`zm${side}${bucket}${unit}`] = 1;
  const get = (rows: unknown[]) =>
    executeEndpoint(
      flow,
      { symbol, from: date, to: date },
      { fetchImpl: async () => jsonResponse(rows) },
    );
  expect((await get([row])).data).toMatchObject({ symbol, rows: [{ date }] });
  await expect(get([row, row])).rejects.toMatchObject({ code: "decode_error" });
  await expect(get([{ ...row, t: "2026-12-15" }])).rejects.toMatchObject({ code: "decode_error" });
  const fetchImpl = vi.fn();
  await expect(
    executeEndpoint(flow, { symbol, from: "2025-01-01", to: date }, { fetchImpl }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  expect(fetchImpl).not.toHaveBeenCalled();
});
it.each([
  [404, 404, "Licence证书不存在", "upstream_blocked", "licence_rejected"],
  [200, 404, "数据不存在", "http_error", "data_missing"],
  [404, 404, "Unknown route", "http_error", "not_found"],
  [403, 403, "权限不足", "upstream_blocked", "entitlement_denied"],
  [200, 429, "Too fast", "rate_limited", "vendor_limit"],
] as const)(
  "classifies HTTP %i and code %i: %s without secret echoes",
  async (status, code, message, category, reason) => {
    const failed = executeEndpoint(
      flow,
      { symbol },
      {
        fetchImpl: async (url) =>
          jsonResponse({ code, message: `${message} ${url}`, licence: options.apiKey }, { status }),
      },
    );
    await expect(failed).rejects.toMatchObject({
      code: category,
      httpStatus: status,
      issues: [reason],
    });
    await failed.catch((e) => expect(String(e)).not.toContain(options.apiKey));
  },
);
it("keeps classified failures inside the governor until decoding finishes, rejecting a queued call without another request", async () => {
  const host = "api.biyingapi.com";
  const governor = new HostGovernor({
    overrides: { [host]: { minIntervalMs: 0, jitterMs: 0, breaker: { failureThreshold: 1 } } },
  });
  const fetchImpl = vi.fn(async () => jsonResponse({ code: 429, message: "quota" }));
  const run = () => executeEndpoint(ticks, { symbol }, { governor, fetchImpl });
  const failures = await Promise.all([run(), run()].map((p) => p.catch((e) => e.code)));
  expect(failures).toEqual(["rate_limited", "host_blocked"]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(governor.state(host).inFlight).toBe(0);
});
it("bounds the response body read and never propagates a path in a transport failure", async () => {
  await expect(
    executeEndpoint(
      ticks,
      { symbol },
      {
        timeoutMs: 15,
        fetchImpl: async (_, init) => ({
          ...jsonResponse(null),
          json: () =>
            new Promise((_, reject) =>
              init?.signal?.addEventListener("abort", () => reject(new Error("deadline"))),
            ),
        }),
      },
    ),
  ).rejects.toMatchObject({ code: "timeout" });
  const error = await executeEndpoint(
    ticks,
    { symbol },
    {
      fetchImpl: async (url) => {
        throw new Error(url);
      },
    },
  ).catch((e) => e);
  expect(error.code).toBe("network_error");
  expect(error.cause).toBeUndefined();
  expect(String(error)).not.toContain(options.apiKey);
});
it("shares the live daily quota with a manual or scheduled sweep", async () => {
  const governor = new HostGovernor({ overrides: { "api.biyingapi.com": { dailyBudget: 1 } } });
  const fetchImpl = vi.fn(async () => jsonResponse(tape));
  await executeEndpoint(ticks, { symbol }, { governor, fetchImpl });
  const samples = await probeAll([ticks], { governor, fetchImpl });
  expect(samples[0]).toMatchObject({ status: "failed", errorCode: "rate_limited" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
