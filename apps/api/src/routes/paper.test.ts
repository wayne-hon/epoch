import type { Auth } from "@epoch/auth";
import { createDatabase, type DatabaseHandle } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";

/**
 * HTTP tests for the GATE 02/03 paper-trading evidence surface.
 *
 * They drive the real app against a migrated in-memory SQLite database, so the
 * route wiring, zod validation, repository upsert semantics and the pure gate
 * evaluation are proven together. The happy path builds a 60-day book that
 * passes GATE 02/03; separate accounts prove `pending` (short window) and
 * `failed` (losing book) are distinguishable at the HTTP boundary.
 */

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 0, 1);

const logger = pino({ level: "silent" });
const JSON_HEADERS = { "content-type": "application/json" };
const post = (body: unknown) => ({
  method: "POST" as const,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

/** Auth stub with no session: proves writes are gated when auth is configured. */
const noSessionAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response("not found", { status: 404 }),
} as unknown as Auth;

interface AccountBody {
  account: {
    id: string;
    strategyId: string;
    name: string;
    initialCapital: number;
    createdAt: string;
  };
}

interface NavBody {
  nav: {
    accountId: string;
    date: string;
    nav: number;
    cash: number;
    positionsValue: number;
    pnlPct: number;
    createdAt: string;
  };
}

interface FillBody {
  fill: {
    id: string;
    accountId: string;
    date: string;
    symbol: string;
    side: "buy" | "sell";
    qty: number;
    price: number;
    notional: number;
    fee: number;
    createdAt: string;
  };
}

interface GateBody {
  gate: "paper" | "small_capital";
  status: "passed" | "failed" | "pending";
  metrics: {
    days: number;
    cumulativeReturn: number | null;
    maxDrawdown: number | null;
    dailyWinRate: number | null;
    averageTurnover: number | null;
    backtestDeviation: number | null;
  };
  checks: Array<{
    label: string;
    passed: boolean;
    value: number;
    threshold: number;
    unit: string;
  }>;
  reasons: string[];
}

interface DetailBody {
  account: AccountBody["account"];
  nav: NavBody["nav"][];
  fills: FillBody["fill"][];
  gates: { paper: GateBody; smallCapital: GateBody };
}

function tradingDay(index: number): string {
  return new Date(START + index * DAY_MS).toISOString().slice(0, 10);
}

/** A steadily rising book: +0.2% per trading day. */
function navFor(index: number, initialCapital = 1_000_000, dailyReturn = 0.002): number {
  return initialCapital * (1 + dailyReturn) ** index;
}

let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let authApp: ReturnType<typeof createApp>;
let accountId: string;

async function createAccount(body: Record<string, unknown>): Promise<AccountBody["account"]> {
  const response = await app.request("/api/v1/paper/accounts", post(body));
  expect(response.status).toBe(201);
  return ((await response.json()) as AccountBody).account;
}

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const config = {
    version: "test",
    apiUrl: "http://localhost:4000",
    webOrigin: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  };
  app = createApp({ db: handle.db, cache: new TtlCache(), auth: null, config, logger });
  authApp = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: noSessionAuth,
    config,
    logger,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("POST /api/v1/paper/accounts", () => {
  it("creates an account (201) and returns the registered baseline", async () => {
    const account = await createAccount({
      strategyId: "sma-cross-600519",
      name: "600519 paper book",
      initialCapital: 1_000_000,
    });
    accountId = account.id;

    expect(account.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(account.strategyId).toBe("sma-cross-600519");
    expect(account.initialCapital).toBe(1_000_000);
    expect(account.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("defaults the starting capital when the body omits it", async () => {
    const account = await createAccount({ strategyId: "default-capital", name: "Default" });
    expect(account.initialCapital).toBe(1_000_000);
  });

  it("400s for an invalid body", async () => {
    for (const body of [
      { strategyId: "", name: "x", initialCapital: 1 },
      { strategyId: "s", name: "", initialCapital: 1 },
      { strategyId: "s", name: "n", initialCapital: 0 },
      { strategyId: "s", name: "n", initialCapital: -5 },
    ]) {
      const response = await app.request("/api/v1/paper/accounts", post(body));
      expect(response.status).toBe(400);
      const parsed = (await response.json()) as { error: { code: string } };
      expect(parsed.error.code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("POST /api/v1/paper/accounts/{id}/nav", () => {
  it("writes 60 daily observations and upserts a corrected close in place", async () => {
    for (let index = 0; index < 60; index += 1) {
      const response = await app.request(
        `/api/v1/paper/accounts/${accountId}/nav`,
        post({ date: tradingDay(index), nav: navFor(index) }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as NavBody;
      expect(body.nav.accountId).toBe(accountId);
      expect(body.nav.date).toBe(tradingDay(index));
      // Derived fields are materialised on write, not left to the client.
      expect(body.nav.cash).toBe(0);
      expect(body.nav.positionsValue).toBeCloseTo(navFor(index), 6);
      expect(body.nav.pnlPct).toBeCloseTo((1 + 0.002) ** index - 1, 10);
    }

    // Correct the final day's close: same day updates instead of appending.
    const corrected = navFor(59) * 1.01;
    const response = await app.request(
      `/api/v1/paper/accounts/${accountId}/nav`,
      post({
        date: tradingDay(59),
        nav: corrected,
        cash: 10_000,
        pnlPct: corrected / 1_000_000 - 1,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as NavBody;
    expect(body.nav.nav).toBeCloseTo(corrected, 6);
    expect(body.nav.cash).toBe(10_000);
    expect(body.nav.positionsValue).toBeCloseTo(corrected - 10_000, 6);
  });

  it("400s for a malformed date or negative NAV", async () => {
    for (const body of [
      { date: "01/05/2026", nav: 1_000_000 },
      { date: "2026-01-05", nav: -1 },
      { date: "2026-01-05", nav: 1_000_000, cash: -1 },
    ]) {
      const response = await app.request(`/api/v1/paper/accounts/${accountId}/nav`, post(body));
      expect(response.status).toBe(400);
    }
  });

  it("404s for an unknown account", async () => {
    const response = await app.request(
      "/api/v1/paper/accounts/00000000-0000-4000-8000-000000000000/nav",
      post({ date: "2026-01-05", nav: 1_000_000 }),
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });
});

describe("POST /api/v1/paper/accounts/{id}/fills", () => {
  it("appends fills (201) and derives notional from qty × price", async () => {
    const response = await app.request(
      `/api/v1/paper/accounts/${accountId}/fills`,
      post({
        date: tradingDay(30),
        symbol: "600519.SH",
        side: "buy",
        qty: 100,
        price: 1_600,
        fee: 8,
      }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as FillBody;
    expect(body.fill.accountId).toBe(accountId);
    expect(body.fill.side).toBe("buy");
    expect(body.fill.notional).toBe(160_000);
    expect(body.fill.fee).toBe(8);

    const second = await app.request(
      `/api/v1/paper/accounts/${accountId}/fills`,
      post({
        date: tradingDay(40),
        symbol: "600519.SH",
        side: "sell",
        qty: 50,
        price: 1_650,
      }),
    );
    expect(second.status).toBe(201);
    expect(((await second.json()) as FillBody).fill.fee).toBe(0);
  });

  it("400s for an invalid side, quantity or price", async () => {
    for (const patch of [{ side: "hold" }, { qty: 0 }, { price: -1 }, { symbol: "" }]) {
      const response = await app.request(
        `/api/v1/paper/accounts/${accountId}/fills`,
        post({
          date: tradingDay(10),
          symbol: "600519.SH",
          side: "buy",
          qty: 100,
          price: 1_600,
          ...patch,
        }),
      );
      expect(response.status).toBe(400);
    }
  });

  it("404s for an unknown account", async () => {
    const response = await app.request(
      "/api/v1/paper/accounts/00000000-0000-4000-8000-000000000000/fills",
      post({ date: tradingDay(10), symbol: "600519.SH", side: "buy", qty: 1, price: 1 }),
    );
    expect(response.status).toBe(404);
  });
});

describe("GET /api/v1/paper/accounts/{id}", () => {
  it("returns the recent NAV window, fills and both gate verdicts", async () => {
    const response = await app.request(`/api/v1/paper/accounts/${accountId}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as DetailBody;

    expect(body.account.id).toBe(accountId);
    // 60 observations, oldest first: the repository page is chronological.
    expect(body.nav).toHaveLength(60);
    expect(body.nav.map((point) => point.date)).toEqual(
      Array.from({ length: 60 }, (_, index) => tradingDay(index)),
    );
    expect(body.fills).toHaveLength(2);
    expect(body.fills.map((fill) => fill.side)).toEqual(["buy", "sell"]);

    // A rising 60-day book with fills passes GATE 02 and GATE 03.
    expect(body.gates.paper.gate).toBe("paper");
    expect(body.gates.paper.status).toBe("passed");
    expect(body.gates.paper.metrics.days).toBe(60);
    expect(body.gates.paper.metrics.cumulativeReturn).toBeGreaterThan(0);
    expect(body.gates.paper.metrics.dailyWinRate).toBe(1);
    expect(body.gates.paper.metrics.averageTurnover).toBeGreaterThan(0);
    expect(body.gates.paper.reasons).toEqual([]);
    expect(body.gates.paper.checks.map((check) => check.label)).toEqual([
      "模拟盘交易日",
      "累计收益",
      "最大回撤",
      "成交记录",
    ]);
    expect(body.gates.paper.checks.every((check) => check.passed)).toBe(true);

    expect(body.gates.smallCapital.gate).toBe("small_capital");
    expect(body.gates.smallCapital.status).toBe("passed");
  });

  it("reports pending, not failed, for a book shorter than 60 trading days", async () => {
    const young = await createAccount({ strategyId: "young", name: "Young book" });
    for (let index = 0; index < 5; index += 1) {
      await app.request(
        `/api/v1/paper/accounts/${young.id}/nav`,
        post({ date: tradingDay(index), nav: navFor(index) }),
      );
    }

    const response = await app.request(`/api/v1/paper/accounts/${young.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as DetailBody;
    expect(body.gates.paper.status).toBe("pending");
    expect(body.gates.paper.metrics.days).toBe(5);
    expect(body.gates.paper.reasons.join(" ")).toContain("60");
  });

  it("reports failed for a 60-day losing book with no fills", async () => {
    const losing = await createAccount({ strategyId: "losing", name: "Losing book" });
    for (let index = 0; index < 60; index += 1) {
      await app.request(
        `/api/v1/paper/accounts/${losing.id}/nav`,
        post({ date: tradingDay(index), nav: navFor(index, 1_000_000, -0.001) }),
      );
    }

    const response = await app.request(`/api/v1/paper/accounts/${losing.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as DetailBody;
    expect(body.gates.paper.status).toBe("failed");
    expect(body.gates.paper.metrics.cumulativeReturn).toBeLessThan(0);
    expect(body.gates.paper.reasons.join(" ")).toContain("累计收益");
    expect(body.gates.paper.reasons.join(" ")).toContain("成交记录");
  });

  it("404s for an unknown account", async () => {
    const response = await app.request(
      "/api/v1/paper/accounts/00000000-0000-4000-8000-000000000000",
    );
    expect(response.status).toBe(404);
  });

  it("400s for a non-UUID account id", async () => {
    const response = await app.request("/api/v1/paper/accounts/not-a-uuid");
    expect(response.status).toBe(400);
  });
});

describe("auth and OpenAPI", () => {
  it("requires a session for writes when auth is configured, but reads stay public", async () => {
    const deniedAccount = await authApp.request(
      "/api/v1/paper/accounts",
      post({ strategyId: "gated", name: "Gated", initialCapital: 1_000 }),
    );
    expect(deniedAccount.status).toBe(401);
    expect(((await deniedAccount.json()) as { error: { code: string } }).error.code).toBe(
      "UNAUTHORIZED",
    );

    const deniedNav = await authApp.request(
      `/api/v1/paper/accounts/${accountId}/nav`,
      post({ date: tradingDay(0), nav: 1_000_000 }),
    );
    expect(deniedNav.status).toBe(401);

    const deniedFill = await authApp.request(
      `/api/v1/paper/accounts/${accountId}/fills`,
      post({ date: tradingDay(0), symbol: "600519.SH", side: "buy", qty: 1, price: 1 }),
    );
    expect(deniedFill.status).toBe(401);

    // Reading evidence is not a mutation: the same app serves it anonymously.
    const read = await authApp.request(`/api/v1/paper/accounts/${accountId}`);
    expect(read.status).toBe(200);
  });

  it("is present in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/paper/accounts");
    expect(document.paths).toHaveProperty("/api/v1/paper/accounts/{id}");
    expect(document.paths).toHaveProperty("/api/v1/paper/accounts/{id}/nav");
    expect(document.paths).toHaveProperty("/api/v1/paper/accounts/{id}/fills");
  });
});
