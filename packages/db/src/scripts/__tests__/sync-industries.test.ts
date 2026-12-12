import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../client";
import { countInstrumentIndustries, listInstrumentIndustries } from "../../repositories/industries";
import { upsertInstrument } from "../../repositories/instruments";
import { INDUSTRY_SYNC_DEFAULT_INTERVAL_MS, parseIndustrySyncArgs } from "../industries/args";
import { formatIndustrySyncSummary } from "../industries/summary";
import {
  describeSyncError,
  INDUSTRY_MEMBERS_ENDPOINT_ID,
  INDUSTRY_SYNC_SOURCE,
  INDUSTRY_TREE_ENDPOINT_ID,
  type IndustrySyncClient,
  syncIndustries,
  toIndustryRows,
} from "../industries/sync";

/**
 * Tests for `db:sync-industries` logic against a real in-memory SQLite store and
 * a structural fake datasource client (no network, fake licence values only).
 *
 * The CLI entry itself (`sync-industries.ts`) is only wiring; everything asserted
 * here — local-symbol filtering, idempotency, partial-failure continuation,
 * `--limit` / `--dry-run` / `--force` and the politeness pause — lives in the
 * `industries/sync` module the entry calls.
 */

const TREE = {
  count: 3,
  industries: [
    { code: "sw_yh", name: "银行" },
    { code: "sw_mt", name: "煤炭" },
    { code: "sw_dz", name: "电子" },
  ],
};

const MEMBERS: Record<string, unknown[]> = {
  sw_yh: [
    { symbol: "000001.SZ", name: "平安银行" },
    { symbol: "600000.SH", name: "浦发银行" },
  ],
  sw_mt: [{ symbol: "601088.SH", name: "中国神华" }],
  sw_dz: [{ symbol: "920319.BJ", name: "星昊医药" }],
};

interface FakeCall {
  id: string;
  params: Record<string, unknown>;
  options: { cache?: boolean; timeoutMs?: number } | undefined;
}

type Handler = (params: Record<string, unknown>) => unknown;

function fakeClient(handlers: Record<string, Handler>): IndustrySyncClient & {
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  return {
    calls,
    async run(id, params = {}, options) {
      calls.push({ id, params, options });
      const handler = handlers[id];
      if (handler === undefined) throw new Error(`unexpected endpoint "${id}"`);
      const value = handler(params);
      if (value instanceof Error) throw value;
      return { data: value };
    },
  };
}

/** Default handlers: a healthy tree + the per-industry members fixtures. */
function healthyHandlers(): Record<string, Handler> {
  return {
    [INDUSTRY_TREE_ENDPOINT_ID]: () => TREE,
    [INDUSTRY_MEMBERS_ENDPOINT_ID]: (params) => {
      const members = MEMBERS[String(params.sectorCode)];
      if (members === undefined)
        throw new Error(`missing members fixture ${String(params.sectorCode)}`);
      return { count: members.length, rows: members };
    },
  };
}

interface SeedInstrument {
  symbol: string;
  name: string;
  market: "cn" | "us";
  exchange: "SSE" | "SZSE" | "BSE" | "NASDAQ";
}

const SEED: readonly SeedInstrument[] = [
  { symbol: "600519.SH", name: "贵州茅台", market: "cn", exchange: "SSE" },
  { symbol: "000001.SZ", name: "平安银行", market: "cn", exchange: "SZSE" },
  { symbol: "300750.SZ", name: "宁德时代", market: "cn", exchange: "SZSE" },
  { symbol: "920319.BJ", name: "星昊医药", market: "cn", exchange: "BSE" },
  { symbol: "AAPL", name: "Apple", market: "us", exchange: "NASDAQ" },
];

let handle: DatabaseHandle;

beforeEach(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  for (const seed of SEED) {
    await upsertInstrument(handle.db, {
      symbol: seed.symbol,
      name: seed.name,
      market: seed.market,
      exchange: seed.exchange,
      currency: seed.market === "us" ? "USD" : "CNY",
      assetClass: "equity",
      sector: null,
      country: seed.market === "us" ? "US" : "CN",
      sharesOutstanding: null,
      lotSize: 100,
      priceLimitPct: 0.1,
    });
  }
}, 30_000);

afterEach(async () => {
  await handle.close();
});

/** Silent run with a frozen clock so `updatedAt` assertions are deterministic. */
function run(
  client: IndustrySyncClient,
  overrides: { limit?: number; dryRun?: boolean; force?: boolean } = {},
) {
  const lines: string[] = [];
  const sleeps: number[] = [];
  const promise = syncIndustries(
    {
      limit: overrides.limit ?? 0,
      dryRun: overrides.dryRun ?? false,
      force: overrides.force ?? false,
      intervalMs: INDUSTRY_SYNC_DEFAULT_INTERVAL_MS,
    },
    {
      db: handle.db,
      client,
      log: (line) => lines.push(line),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => new Date("2026-12-06T10:00:00.000Z"),
    },
  );
  return { promise, lines, sleeps };
}

describe("industry sync mapping", () => {
  it("writes only local instruments with the requested industry name/code and source", async () => {
    const client = fakeClient(healthyHandlers());
    const { promise } = run(client);
    const summary = await promise;

    const rows = await listInstrumentIndustries(handle.db);
    expect(rows).toEqual([
      {
        symbol: "000001.SZ",
        industry: "银行",
        industryCode: "sw_yh",
        subIndustry: null,
        source: INDUSTRY_SYNC_SOURCE,
        updatedAt: "2026-12-06T10:00:00.000Z",
      },
      {
        symbol: "920319.BJ",
        industry: "电子",
        industryCode: "sw_dz",
        subIndustry: null,
        source: INDUSTRY_SYNC_SOURCE,
        updatedAt: "2026-12-06T10:00:00.000Z",
      },
    ]);

    expect(summary).toMatchObject({
      industriesAvailable: 3,
      industriesRequested: 3,
      industriesSucceeded: 3,
      failures: [],
      membersFetched: 4,
      membersMatched: 2,
      symbolsTracked: 2,
      rowsWritten: 2,
      coverage: { covered: 2, total: 4, industries: 2 },
    });
    // The vendor's non-local codes never enter the table.
    expect(rows.map((row) => row.symbol)).not.toContain("600000.SH");
    expect(rows.map((row) => row.symbol)).not.toContain("601088.SH");
  });

  it("is idempotent: a second run converges on the same rows", async () => {
    const first = run(fakeClient(healthyHandlers()));
    await first.promise;
    const rowsAfterFirst = await listInstrumentIndustries(handle.db);

    const second = run(fakeClient(healthyHandlers()));
    const summary = await second.promise;

    expect(await listInstrumentIndustries(handle.db)).toEqual(rowsAfterFirst);
    expect(await countInstrumentIndustries(handle.db)).toBe(2);
    expect(summary.rowsWritten).toBe(2);
    expect(summary.coverage).toEqual({ covered: 2, total: 4, industries: 2 });
  });

  it("keeps going when one industry fails and reports the failure at the end", async () => {
    const handlers = healthyHandlers();
    handlers[INDUSTRY_MEMBERS_ENDPOINT_ID] = (params) => {
      if (params.sectorCode === "sw_mt") return new Error("upstream timeout");
      const members = MEMBERS[String(params.sectorCode)] ?? [];
      return { count: members.length, rows: members };
    };
    const { promise, lines } = run(fakeClient(handlers));
    const summary = await promise;

    expect(summary.industriesSucceeded).toBe(2);
    expect(summary.failures).toEqual([
      { industry: "煤炭", code: "sw_mt", error: "upstream timeout" },
    ]);
    expect(summary.coverage.covered).toBe(2);
    expect((await listInstrumentIndustries(handle.db)).map((row) => row.industry)).toEqual([
      "银行",
      "电子",
    ]);
    expect(lines.some((line) => line.includes("FAILED upstream timeout"))).toBe(true);
  });

  it("maps members through the pure mapper and ignores unknown symbols", () => {
    const rows = toIndustryRows(
      { code: "sw_yh", name: "银行" },
      [
        { symbol: "000001.SZ", name: "平安银行" },
        { symbol: "600000.SH", name: "浦发银行" },
      ],
      new Set(["000001.SZ"]),
      new Date("2026-12-06T10:00:00.000Z"),
    );
    expect(rows).toEqual([
      {
        symbol: "000001.SZ",
        industry: "银行",
        industryCode: "sw_yh",
        subIndustry: null,
        source: INDUSTRY_SYNC_SOURCE,
        updatedAt: new Date("2026-12-06T10:00:00.000Z"),
      },
    ]);
  });
});

describe("industry sync options", () => {
  it("--limit only requests the first N industries", async () => {
    const client = fakeClient(healthyHandlers());
    const { promise, lines } = run(client, { limit: 1 });
    const summary = await promise;

    expect(summary.industriesAvailable).toBe(3);
    expect(summary.industriesRequested).toBe(1);
    expect(client.calls.map((call) => call.id)).toEqual([
      INDUSTRY_TREE_ENDPOINT_ID,
      INDUSTRY_MEMBERS_ENDPOINT_ID,
    ]);
    expect(client.calls[1]?.params).toEqual({ sectorCode: "sw_yh" });
    expect((await listInstrumentIndustries(handle.db)).map((row) => row.symbol)).toEqual([
      "000001.SZ",
    ]);
    expect(lines.some((line) => line.includes("1/1 sw_yh 银行"))).toBe(true);
  });

  it("--dry-run fetches and maps but writes nothing", async () => {
    const { promise } = run(fakeClient(healthyHandlers()), { dryRun: true });
    const summary = await promise;

    expect(summary.dryRun).toBe(true);
    expect(summary.rowsWritten).toBe(0);
    expect(summary.symbolsTracked).toBe(2);
    expect(summary.coverage).toEqual({ covered: 0, total: 4, industries: 0 });
    expect(await countInstrumentIndustries(handle.db)).toBe(0);
  });

  it("--force bypasses the endpoint cache; the default honours it", async () => {
    const cached = fakeClient(healthyHandlers());
    await run(cached).promise;
    expect(cached.calls.every((call) => call.options?.cache === true)).toBe(true);

    const forced = fakeClient(healthyHandlers());
    await run(forced, { force: true }).promise;
    expect(forced.calls.every((call) => call.options?.cache === false)).toBe(true);
  });

  it("paces industry requests by the configured interval and not before the first", async () => {
    const { promise, sleeps } = run(fakeClient(healthyHandlers()));
    await promise;
    expect(sleeps).toEqual([INDUSTRY_SYNC_DEFAULT_INTERVAL_MS, INDUSTRY_SYNC_DEFAULT_INTERVAL_MS]);
  });
});

describe("industry sync failure modes", () => {
  it("rejects when the industry tree itself fails", async () => {
    const client = fakeClient({
      [INDUSTRY_TREE_ENDPOINT_ID]: () => new Error("no licence"),
      [INDUSTRY_MEMBERS_ENDPOINT_ID]: () => ({ rows: [] }),
    });
    await expect(run(client).promise).rejects.toThrow(/no licence/);
  });

  it("rejects when the tree payload carries no industries", async () => {
    const client = fakeClient({
      [INDUSTRY_TREE_ENDPOINT_ID]: () => ({}),
      [INDUSTRY_MEMBERS_ENDPOINT_ID]: () => ({ rows: [] }),
    });
    await expect(run(client).promise).rejects.toThrow(/no industries array/);
  });

  it("formats the summary with coverage, rows and every failure", async () => {
    const client = fakeClient({
      [INDUSTRY_TREE_ENDPOINT_ID]: () => TREE,
      [INDUSTRY_MEMBERS_ENDPOINT_ID]: (params) => {
        if (params.sectorCode === "sw_mt") return new Error("boom");
        return { rows: MEMBERS[String(params.sectorCode)] ?? [] };
      },
    });
    const summary = await run(client).promise;
    const text = formatIndustrySyncSummary(summary);

    expect(text).toContain("coverage: 2/4 (50.0%)");
    expect(text).toContain("industry groups in storage: 2");
    expect(text).toContain("industries: 2/3 ok");
    expect(text).toContain("1 industry group(s) failed:");
    expect(text).toContain("- sw_mt 煤炭: boom");
    expect(describeSyncError("plain")).toBe("plain");
    expect(describeSyncError(new Error("nested"))).toBe("nested");
  });
});

describe("industry sync arguments", () => {
  it("parses the documented flags and defaults", () => {
    expect(parseIndustrySyncArgs([])).toEqual({
      limit: 0,
      dryRun: false,
      force: false,
      intervalMs: INDUSTRY_SYNC_DEFAULT_INTERVAL_MS,
    });
    expect(parseIndustrySyncArgs(["--limit", "5", "--dry-run", "--force"])).toEqual({
      limit: 5,
      dryRun: true,
      force: true,
      intervalMs: INDUSTRY_SYNC_DEFAULT_INTERVAL_MS,
    });
    expect(parseIndustrySyncArgs(["--limit=0"])?.limit).toBe(0);
    expect(parseIndustrySyncArgs(["--help"])).toBeNull();
    expect(parseIndustrySyncArgs(["-h"])).toBeNull();
  });

  it("rejects unknown flags and invalid limits", () => {
    expect(() => parseIndustrySyncArgs(["--bogus"])).toThrow(/unknown option "--bogus"/);
    expect(() => parseIndustrySyncArgs(["--limit"])).toThrow(/non-negative integer/);
    expect(() => parseIndustrySyncArgs(["--limit", "-1"])).toThrow(/non-negative integer/);
    expect(() => parseIndustrySyncArgs(["--limit", "1.5"])).toThrow(/non-negative integer/);
  });
});
