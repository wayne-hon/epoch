import { expect, it, vi } from "vitest";
import { readBiyingPrefix } from "../biying";
import { auditBiyingDocuments } from "../biying-docs";
import { biyingCases, checkBiying } from "../biying-verify";
import { createDatasourceClient } from "../client";
import type { EndpointParams } from "../definition";
import { builtinEndpoints } from "../endpoints";
import { createBiyingCatalog } from "../endpoints/biying-catalog";
import {
  biyingManifest,
  isSupplemental,
  routeId,
  routeOrigin,
  supplementalRoutes,
} from "../endpoints/biying-manifest";
import {
  BIYING_EXTENDED_BARS,
  createBiyingExtendedBarsEndpoint,
} from "../endpoints/equity.extended-bars-biying";
import { createBiyingIndicatorEndpoint } from "../endpoints/equity.indicator-biying";
import { createBiyingRealtimeEndpoint } from "../endpoints/equity.realtime-biying";
import { executeEndpoint } from "../execute";
import { probeAll } from "../probe";
import { EndpointRegistry } from "../registry";
import { jsonResponse } from "./helpers";

const apiKey = "offline-fixture";
const catalog = createBiyingCatalog({ apiKey });
function adapter(doc: number) {
  const route = supplementalRoutes.find((r) => r[0] === doc)!;
  return catalog.find((e) => e.id === routeId(route))!;
}
function run(doc: number, data: unknown, overrides: EndpointParams = {}) {
  const e = adapter(doc);
  return executeEndpoint(
    e,
    { ...e.sampleParams, ...overrides },
    {
      fetchImpl: async (_url, init) => {
        expect(init?.redirect).toBe("error");
        return jsonResponse(data);
      },
    },
  );
}

it("covers every registered adapter and official branch without invoking examples", () => {
  vi.stubEnv("BY_API_KEY", apiKey);
  try {
    const cases = biyingCases(builtinEndpoints);
    expect(cases).toHaveLength(198);
    for (const doc of [247, 293]) expect(cases.filter((c) => c.doc === doc)).toHaveLength(5);
    expect(new Set(cases.map((c) => c.doc)).size).toBe(190);
    expect(new Set(cases.map((c) => c.definition.id)).size).toBe(187);
    const docs = new Map(
      biyingManifest.map((r) => [String(r[0]), `${routeOrigin(r[0])}${r[3]}/fixture`]),
    );
    expect(docs.size).toBe(200);
    expect(auditBiyingDocuments(builtinEndpoints, docs)).toMatchObject({
      extra: [],
      missing: [],
      changed: [],
      dedicated: [291],
      pro: [313, 314, 315, 316, 317, 318, 319, 320, 321],
    });
    docs.delete("33");
    docs.set("999", "unknown");
    docs.set("14", "https://api.biyingapi.com/hslt/ztgc2/");
    expect(auditBiyingDocuments(builtinEndpoints, docs)).toMatchObject({
      extra: ["999"],
      missing: [33],
      changed: [14],
    });
    for (const { doc, definition: e, params } of cases) {
      const r = biyingManifest.find((x) => x[0] === doc)!;
      const url = new URL(e.buildRequest(e.params.parse(params) as EndpointParams).url);
      expect(url.origin).toBe(routeOrigin(doc));
      expect(url.pathname.startsWith(`${r[3]}/`), `#${doc}`).toBe(true);
      expect(url.pathname.endsWith(`/${apiKey}`), e.id).toBe(true);
      expect(e.sourceUrl).not.toContain(apiKey);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("executes all supplemental schemas offline and excludes them from routine sweeps", async () => {
  expect(catalog).toHaveLength(150);
  const fetchImpl = vi.fn();
  expect(await probeAll(catalog, { fetchImpl })).toEqual([]);
  expect(fetchImpl).not.toHaveBeenCalled();
  for (const r of supplementalRoutes) {
    const e = adapter(r[0]);
    expect(isSupplemental(e.id) && isSupplemental(e.capability!)).toBe(true);
    const item: Record<string, unknown> = Object.fromEntries(r[5].split(" ").map((k) => [k, 1]));
    if ("t" in item) item.t = r[4] === "indicator" ? "2025-03-03" : "2026-12-15 09:31:00";
    if ("time" in item) item.time = "2026-12-15 09:31:00";
    expect((await run(r[0], [item])).data).toMatchObject({
      documentId: r[0],
      units: "vendor",
      rows: [item],
      received: 1,
      skipped: 0,
      truncated: false,
    });
    expect(e.params.safeParse({ ...e.sampleParams, url: "https://example.invalid" }).success).toBe(
      false,
    );
  }
});

it("refuses missing credentials, invalid markets, paths, windows and adjustments before transport", async () => {
  const e = createBiyingCatalog({ env: {} })[0]!;
  const fetchImpl = vi.fn();
  await expect(executeEndpoint(e, e.sampleParams, { fetchImpl })).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(fetchImpl).not.toHaveBeenCalled();
  for (const [doc, p] of [
    [34, { symbol: "000001.SH" }],
    [286, { symbol: "600519.SH" }],
    [294, { symbol: "600519.SH" }],
    [224, { category: "../other" }],
    [127, { stage: "2" }],
    [263, { to: "2026-12-20" }],
    [246, { period: "5", adjust: "f" }],
    [246, { limit: 6 }],
    [253, { adjust: "b" }],
  ] as const)
    expect(adapter(doc).params.safeParse({ ...adapter(doc).sampleParams, ...p }).success).toBe(
      false,
    );
});

it("separates emptiness, skips, truncated rows, and invalid or sensitive envelopes", async () => {
  const good = { dm: "000001", mc: "sample" };
  expect((await run(34, [])).data).toMatchObject({ rows: [], received: 0 });
  expect((await run(34, [good, {}, good], { limit: 1 })).data).toMatchObject({
    received: 3,
    skipped: 1,
    truncated: true,
    rows: [good],
  });
  for (const body of [
    { error: apiKey },
    [{}],
    [{ ...good, meta: { value: apiKey } }],
    [{ ...good, meta: { licence: "other" } }],
    [{ ...good, path: "https://api.biyingapi.com/example" }],
  ])
    await expect(run(34, body)).rejects.toMatchObject({ code: "decode_error" });
  await expect(run(34, { code: 108, message: apiKey })).rejects.toMatchObject({
    code: "upstream_blocked",
    issues: ["entitlement_denied"],
  });
  await expect(run(263, [{ time: "2026-12-14", lb: 1 }])).rejects.toMatchObject({
    code: "decode_error",
  });
  await expect(run(246, [{ t: "2026-12-15", o: 1, c: 3, h: 2, l: 1, v: 1 }])).rejects.toMatchObject(
    { code: "decode_error" },
  );
  const results = await checkBiying(
    [{ doc: 34, definition: adapter(34), params: adapter(34).sampleParams }],
    { fetchImpl: async () => jsonResponse({ code: 404, message: `Licence ${apiKey}` }) },
  );
  expect(results[0]).toMatchObject({ issue: "licence_rejected" });
  expect(JSON.stringify(results)).not.toContain(apiKey);
});

it("reads complete elements across UTF-8 chunks and reports only the measured prefix", async () => {
  const row = { text: '中国,]"\\', nested: [{ a: 1, b: 2 }] };
  const stream = (s: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const b of new TextEncoder().encode(s)) controller.enqueue(Uint8Array.of(b));
        controller.close();
      },
    });
  const body = JSON.stringify([row, { second: true }]);
  expect(await readBiyingPrefix(stream(body), 1)).toEqual({ body: [row], prefixOnly: true });
  expect(await readBiyingPrefix(stream(body), 2)).toEqual({
    body: [row, { second: true }],
    prefixOnly: false,
  });
  await expect(readBiyingPrefix(stream('[{"x":'), 1)).rejects.toThrow();
  const e = adapter(109);
  const result = await executeEndpoint(
    e,
    { ...e.sampleParams, limit: 1 },
    { fetchImpl: async () => new Response('[{"dm":"1","mc":"A"},{"dm":"2","mc":"B"}]') },
  );
  expect(result.data).toMatchObject({ received: 1, truncated: true, rows: [{ dm: "1", mc: "A" }] });
});

it("preserves quote identity, indicator period and tail, and rejects duplicate dates", async () => {
  const quote = createBiyingRealtimeEndpoint({ apiKey });
  const symbol = "601857.SH";
  expect(quote.buildRequest({ symbol }).url).toContain("/real/time/601857/");
  expect(
    (
      await executeEndpoint(
        quote,
        { symbol },
        { fetchImpl: async () => jsonResponse({ p: 11, yc: 10, v: 5 }) },
      )
    ).data,
  ).toMatchObject({ symbol, prevClose: 10, volume: 500, changePercent: 0.1 });
  const weekly = createBiyingIndicatorEndpoint("ma", { apiKey });
  const runWeekly = (rows: unknown[]) =>
    executeEndpoint(
      weekly,
      { symbol, level: "w", limit: 1 },
      { fetchImpl: async () => jsonResponse(rows) },
    );
  const latest = { t: "2026-12-11", ma5: 11 };
  expect((await runWeekly([latest, { t: "2026-12-04", ma5: null }])).data).toMatchObject({
    level: "w",
    symbol,
    rows: [{ date: latest.t, values: { ma5: 11 } }],
  });
  await expect(runWeekly([latest, latest])).rejects.toMatchObject({ code: "decode_error" });
  await expect(runWeekly([{ t: latest.t, other: 1 }])).rejects.toMatchObject({
    code: "decode_error",
  });
});

it("honours BY disable for both direct and capability access without contacting the vendor", async () => {
  const registry = new EndpointRegistry();
  const e = registry.register(adapter(34));
  const fetchImpl = vi.fn();
  const client = createDatasourceClient({
    registry,
    fetchImpl,
    env: { VENDOR_DISABLE: "biying", BY_API_KEY: apiKey },
  });
  for (const name of [e.id, e.capability!])
    await expect(client.run(name, e.sampleParams)).rejects.toMatchObject({
      code: "blocked_endpoint",
    });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each(BIYING_EXTENDED_BARS)(
  "scales the $level query by period and caps it at ten years",
  (variant) => {
    const e = createBiyingExtendedBarsEndpoint(variant, {
      apiKey,
      now: () => Date.parse("2026-12-15T08:00:00Z"),
    });
    const url = new URL(e.buildRequest(e.sampleParams).url);
    const start = url.searchParams.get("st")!;
    const days =
      (Date.parse("2026-12-15") - Date.parse(start.replace(/^(....)(..)(..)$/, "$1-$2-$3"))) /
      86400000;
    expect(days).toBeGreaterThanOrEqual(Math.min(3652, variant.periodDays * 12));
    expect(days).toBeLessThanOrEqual(3652);
    expect(url.searchParams.get("lt")).toBe("12");
  },
);
