import { randomUUID } from "node:crypto";
import type { Auth } from "@epoch/auth";
import { createSyntheticProvider } from "@epoch/core";
import {
  createDatabase,
  type DatabaseHandle,
  insertCandles,
  listAudit,
  upsertInstrument,
} from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { configureMarketDatasourceClient, type MarketDatasourceClient } from "../routes/market";
import { configureQuotesDatasourceClient, type QuotesDatasourceClient } from "../routes/quotes";
import {
  configureInstrumentProfileClient,
  type InstrumentProfileClient,
} from "../services/instrument-profile";
import { MCP_ACTION_COUNT } from "./catalog";
import { bearerMatches, MCP_LATEST_PROTOCOL_VERSION, MCP_SERVER_NAME, tokenIdOf } from "./server";

/**
 * HTTP contract for the MCP endpoint (`POST /api/v1/mcp`).
 *
 * Runs the real app over an in-memory SQLite database, exactly like the REST
 * suites. The vendor-facing interface-layer clients are injected with
 * deterministic fakes, so the quote/pool/intraday actions exercise their real
 * route loaders without ever touching the network.
 */

const asOf = new Date(Date.UTC(2026, 11, 1));
const logger = pino({ level: "silent" });
const SYMBOL = "600519.SH";
const MCP_URL = "/api/v1/mcp";
const MCP_ALIAS_URL = "/mcp";
const TOKEN = "mcp-r42-integration-token-0123456789";

const CONFIG = {
  version: "test",
  apiUrl: "http://localhost:4000",
  webOrigin: "http://localhost:3000",
  trustedOrigins: ["http://localhost:3000"],
};

const JSON_HEADERS = { "content-type": "application/json" };

/* ------------------------------------------------------------------ */
/* Deterministic interface-layer fakes                                 */
/* ------------------------------------------------------------------ */

const quotesClient: QuotesDatasourceClient = {
  async run(id, params) {
    if (id === "quote.batch.cn") {
      const symbols = (params?.symbols as string[] | undefined) ?? [];
      return {
        data: {
          quotes: symbols.map((symbol) => ({
            symbol,
            price: 1712.5,
            prevClose: 1700,
            change: 12.5,
            changePercent: 0.00735,
            open: 1705,
            high: 1715,
            low: 1700,
            volume: 1_000,
            amount: 1_712_500,
            time: "2026-12-04T15:00:00+08:00",
          })),
          skipped: 0,
        },
      };
    }
    return {
      data: {
        price: 3_900.1,
        prevClose: 3_880,
        change: 20.1,
        changePercent: 0.00518,
        time: "2026-12-04T15:00:00+08:00",
      },
    };
  },
};

const marketClient: MarketDatasourceClient = {
  async run(id, params) {
    if (id === "equity.pool.cn") {
      return {
        data: {
          rows: [{ symbol: "600519.SH", name: "贵州茅台", price: 1700.5, changePercent: 0.05 }],
        },
      };
    }
    if (params?.level === "primary") {
      return { data: { level: "primary", count: 1, rows: [{ code: "BK0477", name: "白酒" }] } };
    }
    return {
      data: {
        level: "detail",
        sector: String(params?.sector ?? "BK0477"),
        count: 1,
        rows: [{ symbol: "600519.SH", name: "贵州茅台" }],
      },
    };
  },
};

const profileClient: InstrumentProfileClient = {
  async run(id) {
    switch (id) {
      case "quote.snapshot.cn":
        return {
          data: {
            open: 1700,
            prevClose: 1690,
            price: 1705,
            high: 1710,
            low: 1695,
            volume: 1_000,
            amount: 1_700_000,
            date: "2026-12-04",
            time: "15:00:00",
          },
        };
      case "cn.equity.announcements":
        return { data: { total: 1, announcements: [] } };
      case "cn.equity.intraday_today":
        return {
          data: {
            symbol: SYMBOL,
            date: "2026-12-04",
            prevClose: 1700,
            points: [
              { time: "09:31", price: 1701, avgPrice: 1700.5, volume: 100, amount: 170_050 },
            ],
          },
        };
      case "equity.minute_bars.cn":
      case "cn.equity.minute_bars":
        return {
          data: {
            symbol: SYMBOL,
            interval: "5m",
            bars: [
              {
                time: "2026-12-04T09:35:00+08:00",
                open: 1700,
                high: 1702,
                low: 1699,
                close: 1701,
                volume: 100,
              },
            ],
          },
        };
      case "quote.depth.cn":
        return {
          data: {
            asks: [{ price: 1701, volume: 100 }],
            bids: [{ price: 1699, volume: 200 }],
            time: "2026-12-04T10:00:00+08:00",
          },
        };
      default:
        throw new Error(`unexpected interface endpoint: ${id}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/* Auth stubs (same shape as routes/roles.test.ts)                     */
/* ------------------------------------------------------------------ */

const ROLE_IDS = {
  viewer: "role-viewer",
  researcher: "role-researcher",
  approver: "role-approver",
};
type TestRole = keyof typeof ROLE_IDS;

function as(role: TestRole): string {
  return `session=${ROLE_IDS[role]}`;
}

function roleAuth(): Auth {
  return {
    handler: async () => new Response("not found", { status: 404 }),
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const match = /^session=(.+)$/.exec(headers.get("cookie") ?? "");
        const id = match?.[1] ?? "";
        const role = (Object.keys(ROLE_IDS) as TestRole[]).find((key) => ROLE_IDS[key] === id);
        if (!role) return null;
        return {
          user: { id, name: role, email: `${id}@example.com`, role },
        };
      },
    },
  } as unknown as Auth;
}

const noSessionAuth = {
  handler: async () => new Response("not found", { status: 404 }),
  api: { getSession: async () => null },
} as unknown as Auth;

/* ------------------------------------------------------------------ */

let handle: DatabaseHandle;
let anonymousApp: ReturnType<typeof createApp>;
let roleApp: ReturnType<typeof createApp>;
let noSessionApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const provider = createSyntheticProvider({ asOf });
  const instrument = await upsertInstrument(handle.db, {
    symbol: SYMBOL,
    name: "贵州茅台",
    market: "cn",
    exchange: "SSE",
    currency: "CNY",
    assetClass: "equity",
    lotSize: 100,
    priceLimitPct: 0.1,
  });
  const candles = await provider.getCandles({ symbol: SYMBOL, interval: "1d" });
  await insertCandles(
    handle.db,
    candles.map((candle) => ({
      instrumentId: instrument.id,
      interval: "1d" as const,
      ts: new Date(candle.time),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
    })),
  );

  configureQuotesDatasourceClient(quotesClient);
  configureMarketDatasourceClient(marketClient);
  configureInstrumentProfileClient(profileClient);

  anonymousApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: null,
    config: CONFIG,
    logger,
  });
  roleApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: roleAuth(),
    config: CONFIG,
    logger,
  });
  noSessionApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: noSessionAuth,
    config: CONFIG,
    logger,
  });
}, 120_000);

afterAll(async () => {
  configureQuotesDatasourceClient(null);
  configureMarketDatasourceClient(null);
  configureInstrumentProfileClient(null);
  await handle.close();
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

interface RpcErrorData {
  code: string;
  message: string;
  execution: string;
  effects: string[];
  issues?: Array<{ path: string; message: string }>;
}

interface RpcResponse<T = unknown> {
  jsonrpc: string;
  id: string | number | null;
  result?: T;
  error?: { code: number; message: string; data: RpcErrorData };
}

interface HttpErrorBody {
  error: {
    code: string;
    message: string;
    execution: string;
    effects: string[];
    requestId?: string;
  };
}

interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

interface ToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { effects: string[] };
}

function rpcInit(body: unknown, headers: Record<string, string> = {}) {
  return {
    method: "POST" as const,
    headers: { ...JSON_HEADERS, ...headers },
    body: JSON.stringify(body),
  };
}

async function callRpc<T = unknown>(
  app: ReturnType<typeof createApp>,
  id: string | number,
  method: string,
  params?: unknown,
  headers: Record<string, string> = {},
  url = MCP_URL,
): Promise<RpcResponse<T>> {
  const response = await app.request(url, rpcInit({ jsonrpc: "2.0", id, method, params }, headers));
  expect(response.status).toBe(200);
  return (await response.json()) as RpcResponse<T>;
}

function callTool(
  app: ReturnType<typeof createApp>,
  name: string,
  args: unknown,
  headers: Record<string, string> = {},
): Promise<RpcResponse<ToolCallResult>> {
  return callRpc<ToolCallResult>(
    app,
    randomUUID(),
    "tools/call",
    { name, arguments: args },
    headers,
  );
}

/** Parses the JSON document carried by a `tools/call` content block. */
function toolPayload<T>(response: RpcResponse<ToolCallResult>): T {
  expect(response.error).toBeUndefined();
  const text = response.result?.content[0]?.text;
  expect(typeof text).toBe("string");
  return JSON.parse(text as string) as T;
}

/** Runs `fn` with `MCP_TOKEN` set (or removed) and always restores the previous value. */
async function withToken<T>(token: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.MCP_TOKEN;
  if (token === undefined) delete process.env.MCP_TOKEN;
  else process.env.MCP_TOKEN = token;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MCP_TOKEN;
    else process.env.MCP_TOKEN = previous;
  }
}

/* ------------------------------------------------------------------ */
/* Protocol                                                            */
/* ------------------------------------------------------------------ */

describe("MCP protocol", () => {
  it("answers initialize with capabilities, server info and instructions", async () => {
    const response = await callRpc<{
      protocolVersion: string;
      capabilities: { tools: { listChanged: boolean } };
      serverInfo: { name: string; title: string; version: string };
      instructions: string;
    }>(anonymousApp, 1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });
    expect(response.jsonrpc).toBe("2.0");
    expect(response.id).toBe(1);
    expect(response.result?.protocolVersion).toBe("2024-11-05");
    expect(response.result?.capabilities.tools.listChanged).toBe(false);
    expect(response.result?.serverInfo.name).toBe(MCP_SERVER_NAME);
    expect(response.result?.serverInfo.version).toBe("test");
    expect(response.result?.instructions.length).toBeGreaterThan(40);
  });

  it("falls back to the latest supported protocol version for an unknown one", async () => {
    const response = await callRpc<{ protocolVersion: string }>(anonymousApp, 2, "initialize", {
      protocolVersion: "1999-01-01",
    });
    expect(response.result?.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);
  });

  it("answers ping", async () => {
    const response = await callRpc<Record<string, never>>(anonymousApp, 3, "ping");
    expect(response.result).toEqual({});
  });

  it("accepts notifications with 202 and no JSON-RPC body", async () => {
    const response = await anonymousApp.request(
      MCP_URL,
      rpcInit({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("serves the same endpoint under the /mcp alias", async () => {
    const response = await callRpc<Record<string, never>>(
      anonymousApp,
      4,
      "ping",
      undefined,
      {},
      MCP_ALIAS_URL,
    );
    expect(response.result).toEqual({});
  });

  it("lists every catalog action with its schema and effect annotations", async () => {
    const response = await callRpc<{ tools: ToolEntry[] }>(anonymousApp, 5, "tools/list");
    const tools = response.result?.tools ?? [];
    expect(tools).toHaveLength(MCP_ACTION_COUNT);
    expect(tools.map((tool) => tool.name)).toContain("get_quotes");
    expect(tools.map((tool) => tool.name)).toContain("research_validate");
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(tool.inputSchema).not.toHaveProperty("$schema");
      expect(Array.isArray(tool.annotations.effects)).toBe(true);
      expect(tool.annotations.effects.length).toBeGreaterThan(0);
    }
    const quotes = tools.find((tool) => tool.name === "get_quotes");
    expect(quotes?.annotations.effects).toEqual(["read", "external"]);
  });

  it("reports an unknown method as JSON-RPC -32601", async () => {
    const response = await callRpc(anonymousApp, 6, "resources/list");
    expect(response.error?.code).toBe(-32601);
    expect(response.error?.data.code).toBe("METHOD_NOT_FOUND");
  });

  it("rejects invalid JSON with the unified 400 envelope", async () => {
    const response = await anonymousApp.request(MCP_URL, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{not json",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as HttpErrorBody;
    expect(body.error.code).toBe("PARSE_ERROR");
    expect(body.error.execution).toBe("transport");
  });

  it("rejects batch requests", async () => {
    const response = await anonymousApp.request(MCP_URL, rpcInit([]));
    expect(response.status).toBe(400);
    expect(((await response.json()) as HttpErrorBody).error.code).toBe("INVALID_REQUEST");

    const missingJsonRpc = await anonymousApp.request(MCP_URL, rpcInit({ id: 1, method: "ping" }));
    expect(missingJsonRpc.status).toBe(400);
    expect(((await missingJsonRpc.json()) as HttpErrorBody).error.code).toBe("INVALID_REQUEST");
  });
});

/* ------------------------------------------------------------------ */
/* Authentication matrix                                               */
/* ------------------------------------------------------------------ */

describe("MCP authentication matrix", () => {
  it("requires the bearer token when MCP_TOKEN is configured", async () => {
    await withToken(TOKEN, async () => {
      const missing = await anonymousApp.request(
        MCP_URL,
        rpcInit({ jsonrpc: "2.0", id: 1, method: "ping" }),
      );
      expect(missing.status).toBe(401);
      const missingBody = (await missing.json()) as HttpErrorBody;
      expect(missingBody.error.code).toBe("UNAUTHORIZED");
      expect(missingBody.error.execution).toBe("authorization");

      const wrong = await anonymousApp.request(
        MCP_URL,
        rpcInit(
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { authorization: "Bearer definitely-not-the-token" },
        ),
      );
      expect(wrong.status).toBe(401);

      // A session cookie must not bypass token mode.
      const cookieOnly = await anonymousApp.request(
        MCP_URL,
        rpcInit({ jsonrpc: "2.0", id: 1, method: "ping" }, { cookie: as("approver") }),
      );
      expect(cookieOnly.status).toBe(401);

      const allowed = await callRpc(anonymousApp, 1, "tools/list", undefined, {
        authorization: `Bearer ${TOKEN}`,
      });
      expect(allowed.result).toMatchObject({ tools: expect.any(Array) });
    });
  });

  it("uses the session when MCP_TOKEN is absent", async () => {
    await withToken(undefined, async () => {
      const denied = await noSessionApp.request(
        MCP_URL,
        rpcInit({ jsonrpc: "2.0", id: 1, method: "ping" }),
      );
      expect(denied.status).toBe(401);
      expect(((await denied.json()) as HttpErrorBody).error.code).toBe("UNAUTHORIZED");

      // A read-only viewer may still discover and use read actions.
      const viewer = await callRpc(roleApp, 1, "tools/list", undefined, { cookie: as("viewer") });
      expect(viewer.result).toMatchObject({ tools: expect.any(Array) });

      const anonymousDev = await callRpc(anonymousApp, 1, "ping");
      expect(anonymousDev.result).toEqual({});
    });
  });

  it("compares bearer tokens in constant time without leaking length", () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerMatches(`bearer   ${TOKEN}  `, TOKEN)).toBe(true);
    expect(bearerMatches("Bearer wrong-token-of-same-length!!!!!", TOKEN)).toBe(false);
    expect(bearerMatches("Bearer short", TOKEN)).toBe(false);
    expect(bearerMatches("Bearer ", TOKEN)).toBe(false);
    expect(bearerMatches("Basic abc", TOKEN)).toBe(false);
    expect(bearerMatches(undefined, TOKEN)).toBe(false);
  });

  it("derives a stable, non-reversible token id for the audit actor", () => {
    const first = tokenIdOf(TOKEN);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(tokenIdOf(TOKEN)).toBe(first);
    expect(tokenIdOf("another-token")).not.toBe(first);
    expect(TOKEN.includes(first)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Tool calls                                                          */
/* ------------------------------------------------------------------ */

describe("MCP tools/call", () => {
  it("executes read actions through the same loaders the REST routes use", async () => {
    const quotes = toolPayload<{
      status: string;
      data?: { quotes: Array<{ symbol: string; price: number }>; asOf: string };
    }>(await callTool(anonymousApp, "get_quotes", { symbols: [SYMBOL] }));
    expect(quotes.status).toBe("ok");
    expect(quotes.data?.quotes[0]?.symbol).toBe(SYMBOL);
    expect(quotes.data?.quotes[0]?.price).toBe(1712.5);

    const index = toolPayload<{ status: string; data?: { quotes: unknown[] } }>(
      await callTool(anonymousApp, "get_index_quotes", { symbols: ["000001.SH"] }),
    );
    expect(index.status).toBe("ok");
    expect(index.data?.quotes).toHaveLength(1);

    const candles = toolPayload<{ symbol: string; interval: string; candles: unknown[] }>(
      await callTool(anonymousApp, "get_candles", { symbol: SYMBOL, interval: "1d" }),
    );
    expect(candles.symbol).toBe(SYMBOL);
    expect(candles.interval).toBe("1d");
    expect(candles.candles.length).toBeGreaterThan(50);

    const profile = toolPayload<{
      instrument: { symbol: string };
      quote: { status: string; data?: { price: number } };
    }>(await callTool(anonymousApp, "get_instrument_profile", { symbol: SYMBOL }));
    expect(profile.instrument.symbol).toBe(SYMBOL);
    expect(profile.quote.status).toBe("ok");
    expect(profile.quote.data?.price).toBe(1705);

    const intraday = toolPayload<{ status: string; data?: { points: unknown[] } }>(
      await callTool(anonymousApp, "get_intraday", { symbol: SYMBOL }),
    );
    expect(intraday.status).toBe("ok");
    expect(intraday.data?.points).toHaveLength(1);

    const minuteBars = toolPayload<{ status: string; data?: { interval: string } }>(
      await callTool(anonymousApp, "get_minute_bars", { symbol: SYMBOL, interval: "5m" }),
    );
    expect(minuteBars.status).toBe("ok");
    expect(minuteBars.data?.interval).toBe("5m");

    const depth = toolPayload<{ status: string; data?: { asks: unknown[]; bids: unknown[] } }>(
      await callTool(anonymousApp, "get_depth", { symbol: SYMBOL }),
    );
    expect(depth.status).toBe("ok");
    expect(depth.data?.asks).toHaveLength(1);
    expect(depth.data?.bids).toHaveLength(1);

    const overview = toolPayload<{ market: string; session: { status: string }; totals: unknown }>(
      await callTool(anonymousApp, "get_market_overview", { market: "cn" }),
    );
    expect(overview.market).toBe("cn");
    expect(typeof overview.session.status).toBe("string");
    expect(overview.totals).toBeDefined();

    const boards = toolPayload<{ universe: number; limitUp: unknown[] }>(
      await callTool(anonymousApp, "get_market_boards", {}),
    );
    expect(boards.universe).toBeGreaterThan(0);
    expect(Array.isArray(boards.limitUp)).toBe(true);

    const pools = toolPayload<{ status: string; data?: { rows: unknown[] } }>(
      await callTool(anonymousApp, "get_market_pools", { pool: "limit_up" }),
    );
    expect(pools.status).toBe("ok");
    expect(pools.data?.rows).toHaveLength(1);

    const primary = toolPayload<{ status: string; data?: { rows: unknown[] } }>(
      await callTool(anonymousApp, "get_market_sectors", { level: "primary" }),
    );
    expect(primary.status).toBe("ok");
    expect(primary.data?.rows).toHaveLength(1);

    const detail = toolPayload<{ status: string; data?: { sector: string; rows: unknown[] } }>(
      await callTool(anonymousApp, "get_market_sectors", {
        level: "detail",
        sector: "BK0477",
      }),
    );
    expect(detail.status).toBe("ok");
    expect(detail.data?.sector).toBe("BK0477");
    expect(detail.data?.rows).toHaveLength(1);
  }, 30_000);

  it("runs the backtest tool as pure read+code", async () => {
    const result = toolPayload<{
      symbol: string;
      metrics: { tradeCount: number };
      equityCurve: unknown[];
      trades: unknown[];
    }>(
      await callTool(anonymousApp, "run_backtest", {
        symbol: SYMBOL,
        strategy: { fast: 5, slow: 10 },
      }),
    );
    expect(result.symbol).toBe(SYMBOL);
    expect(typeof result.metrics.tradeCount).toBe("number");
    expect(Array.isArray(result.equityCurve)).toBe(true);
    expect(Array.isArray(result.trades)).toBe(true);
  }, 30_000);

  it("reports an unknown tool as JSON-RPC -32602 UNKNOWN_TOOL", async () => {
    const response = await callTool(anonymousApp, "get_everything", {});
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.data.code).toBe("UNKNOWN_TOOL");
    expect(response.result).toBeUndefined();
  });

  it("rejects arguments that do not match the advertised schema", async () => {
    const invalid = await callTool(anonymousApp, "get_quotes", { symbols: [] });
    expect(invalid.error?.code).toBe(-32602);
    expect(invalid.error?.data.code).toBe("INVALID_PARAMS");
    expect(invalid.error?.data.issues?.[0]?.path).toBe("symbols");

    const notAnObject = await callRpc(anonymousApp, 7, "tools/call", {
      name: "get_quotes",
      arguments: ["600519.SH"],
    });
    expect(notAnObject.error?.code).toBe(-32602);
    expect(notAnObject.error?.data.code).toBe("INVALID_PARAMS");

    const noName = await callRpc(anonymousApp, 8, "tools/call", {});
    expect(noName.error?.code).toBe(-32602);
  });

  it("turns a handler failure into an isError result with the unified error shape", async () => {
    const response = await callTool(anonymousApp, "get_candles", { symbol: "999999.SH" });
    const failure = toolPayload<{ code: string; message: string; execution: string }>(response);
    expect(response.result?.isError).toBe(true);
    expect(failure.code).toBe("NOT_FOUND");
    expect(failure.execution).toBe("tool");
  });
});

/* ------------------------------------------------------------------ */
/* Write approval gate                                                 */
/* ------------------------------------------------------------------ */

describe("MCP write gate", () => {
  const unknownExperiment = randomUUID();

  it("403s a viewer calling the write action", async () => {
    const response = await roleApp.request(
      MCP_URL,
      rpcInit(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "research_validate", arguments: { experimentId: unknownExperiment } },
        },
        { cookie: as("viewer") },
      ),
    );
    expect(response.status).toBe(403);
    const body = (await response.json()) as HttpErrorBody;
    expect(body.error.code).toBe("FORBIDDEN_ROLE");
    expect(body.error.execution).toBe("authorization");
    expect(body.error.effects).toEqual(["read", "write"]);
  });

  it("403s a researcher (approver+ is required for writes)", async () => {
    const response = await roleApp.request(
      MCP_URL,
      rpcInit(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "research_validate", arguments: { experimentId: unknownExperiment } },
        },
        { cookie: as("researcher") },
      ),
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as HttpErrorBody).error.code).toBe("FORBIDDEN_ROLE");
  });

  it("lets an approver session past the gate (the experiment lookup is the next failure)", async () => {
    const response = await roleApp.request(
      MCP_URL,
      rpcInit(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "research_validate", arguments: { experimentId: unknownExperiment } },
        },
        { cookie: as("approver") },
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as RpcResponse<ToolCallResult>;
    expect(body.result?.isError).toBe(true);
    expect(toolPayload<{ code: string }>(body).code).toBe("NOT_FOUND");
  });

  it("lets the bearer token write without a session", async () => {
    await withToken(TOKEN, async () => {
      const response = await callTool(
        anonymousApp,
        "research_validate",
        { experimentId: unknownExperiment },
        { authorization: `Bearer ${TOKEN}` },
      );
      expect(response.result?.isError).toBe(true);
      expect(toolPayload<{ code: string }>(response).code).toBe("NOT_FOUND");
    });
  });

  it("validates an experiment and records the trial with source=agent", async () => {
    const hypothesis = await anonymousApp.request(
      "/api/v1/research/hypotheses",
      rpcInit({
        title: "MCP validation hypothesis",
        economicClaim: "A 20/60 SMA crossover captures medium-term trend persistence.",
        dependentVariable: "forward 5-day return",
        predictors: ["sma20", "sma60"],
        sampleFrom: "2022-01-04",
        sampleTo: "2026-12-01",
        nullHypothesis: "The crossover has no edge after costs.",
        economicStory: "Slow institutional flows make trends persist.",
      }),
    );
    expect(hypothesis.status).toBe(201);
    const { hypothesis: created } = (await hypothesis.json()) as { hypothesis: { id: string } };

    const experiment = await anonymousApp.request(
      "/api/v1/research/experiments",
      rpcInit({
        hypothesisId: created.id,
        strategySpec: {
          kind: "sma_cross",
          symbol: SYMBOL,
          interval: "1d",
          fast: 20,
          slow: 60,
          market: "cn",
          lotSize: 100,
          priceLimitPct: 0.1,
        },
        splitConfig: { folds: 4, embargo: 3, horizon: 1 },
        costModel: { feeBps: 5, slippageBps: 2 },
      }),
    );
    expect(experiment.status).toBe(201);
    const { experiment: spec } = (await experiment.json()) as { experiment: { id: string } };

    const response = await callTool(anonymousApp, "research_validate", {
      experimentId: spec.id,
    });
    const result = toolPayload<{
      trial: { id: string; seq: number; params: Record<string, unknown> };
      trialCount: number;
      report: { statistics: { trials: number } };
    }>(response);
    expect(response.result?.isError).toBeUndefined();
    expect(result.trial.seq).toBe(1);
    expect(result.trialCount).toBe(1);
    // Provenance: an agent-produced degree of freedom must never look human.
    expect(result.trial.params.source).toBe("agent");

    const detail = await anonymousApp.request(`/api/v1/research/experiments/${spec.id}`);
    const detailBody = (await detail.json()) as {
      trials: Array<{ id: string; params: Record<string, unknown> }>;
    };
    expect(detailBody.trials[0]?.id).toBe(result.trial.id);
    expect(detailBody.trials[0]?.params.source).toBe("agent");
  }, 60_000);
});

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

describe("MCP audit trail", () => {
  it("records mcp.call for tool calls with effects but without argument values", async () => {
    const marker = "600519.SH";
    await callTool(anonymousApp, "get_quotes", { symbols: [marker] });

    const entries = await listAudit(handle.db, {
      action: "mcp.call",
      entityId: "get_quotes",
      limit: 20,
    });
    const entry = entries[0];
    expect(entry).toBeDefined();
    if (!entry) return;
    expect(entry.actorId).toBe("mcp:anonymous");
    expect(entry.entity).toBe("mcp");
    expect(entry.requestId).toEqual(expect.any(String));
    const payload = entry.payload as {
      name: string;
      effects: string[];
      ok: boolean;
      argKeys: string[];
      resultBytes: number;
    };
    expect(payload.name).toBe("get_quotes");
    expect(payload.effects).toEqual(["read", "external"]);
    expect(payload.ok).toBe(true);
    expect(payload.argKeys).toEqual(["symbols"]);
    expect(payload.resultBytes).toBeGreaterThan(0);
    // Values never reach the ledger: the symbol is an argument, not evidence.
    expect(JSON.stringify(entry.payload)).not.toContain(marker);
  });

  it("records the denied write attempt and the role denial", async () => {
    await roleApp.request(
      MCP_URL,
      rpcInit(
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "research_validate", arguments: { experimentId: randomUUID() } },
        },
        { cookie: as("viewer") },
      ),
    );

    const denied = await listAudit(handle.db, {
      action: "mcp.call",
      entityId: "research_validate",
      actorId: "mcp:user:role-viewer",
      limit: 5,
    });
    expect(denied[0]?.payload).toMatchObject({
      name: "research_validate",
      effects: ["read", "write"],
      ok: false,
      code: "FORBIDDEN_ROLE",
    });

    const roleDenials = await listAudit(handle.db, {
      action: "auth.role_denied",
      entity: "mcp",
      limit: 5,
    });
    expect(roleDenials[0]?.payload).toMatchObject({ required: "approver", actual: "viewer" });
  });

  it("records the authenticated actor as mcp:<tokenId> in token mode", async () => {
    await withToken(TOKEN, async () => {
      await callRpc(anonymousApp, 10, "tools/list", undefined, {
        authorization: `Bearer ${TOKEN}`,
      });
      await callTool(
        anonymousApp,
        "get_quotes",
        { symbols: [SYMBOL] },
        { authorization: `Bearer ${TOKEN}` },
      );
    });
    const entries = await listAudit(handle.db, {
      action: "mcp.call",
      actorId: `mcp:token:${tokenIdOf(TOKEN)}`,
      limit: 5,
    });
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.payload).toMatchObject({ actorKind: "token", ok: true });
  });
});
