import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { appendPaperFill, listPaperFills } from "../repositories/orders";
import {
  createPaperAccount,
  getPaperAccount,
  listPaperAccounts,
  listPaperNav,
  listRecentPaperNav,
  upsertPaperNav,
} from "../repositories/paper";
import { paperAccounts, paperFills, paperNav } from "../schema";

/**
 * Integration tests against a real migrated SQLite database (in memory).
 *
 * They prove the contract GATE 02 relies on: one NAV row per account per day
 * (upsert, not append), a strictly ascending series, fills that stay ordered and
 * price the notional, and the foreign-key cascade that keeps an account's
 * evidence atomic with the account itself. No mocks: the constraints and the
 * `ON CONFLICT` update are the point.
 */

describe("paper accounts", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("creates an account, reads it back and lists it by strategy", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "sma-cross-600519",
      name: "  600519 paper book  ",
      initialCapital: 1_000_000,
    });

    expect(account.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(account.strategyId).toBe("sma-cross-600519");
    // Values are trimmed before they become evidence.
    expect(account.name).toBe("600519 paper book");
    expect(account.initialCapital).toBe(1_000_000);
    expect(Date.parse(account.createdAt)).not.toBeNaN();

    await expect(getPaperAccount(db, account.id)).resolves.toEqual(account);
    await expect(getPaperAccount(db, "does-not-exist")).resolves.toBeNull();

    const listed = await listPaperAccounts(db, { strategyId: "sma-cross-600519" });
    expect(listed.map((row) => row.id)).toEqual([account.id]);
    await expect(listPaperAccounts(db, { strategyId: "other" })).resolves.toEqual([]);
  });

  it("rejects an account with non-positive capital or an empty key", async () => {
    await expect(
      createPaperAccount(db, { strategyId: "s", name: "n", initialCapital: 0 }),
    ).rejects.toThrow(/initialCapital/);
    await expect(
      createPaperAccount(db, { strategyId: "", name: "n", initialCapital: 1 }),
    ).rejects.toThrow(/strategyId/);
  });

  it("upserts one NAV row per account per day and keeps the original createdAt", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "nav-upsert",
      name: "NAV upsert",
      initialCapital: 100_000,
    });

    const first = await upsertPaperNav(db, account.id, {
      date: "2026-01-05",
      nav: 101_000,
      cash: 41_000,
    });
    expect(first).not.toBeNull();
    expect(first?.positionsValue).toBe(60_000); // nav - cash default
    expect(first?.pnlPct).toBeCloseTo(0.01, 12); // nav / initialCapital - 1
    expect(first?.createdAt).toBeTruthy();

    // Same day, corrected close: update in place, values replaced, createdAt kept.
    const second = await upsertPaperNav(db, account.id, {
      date: "2026-01-05",
      nav: 99_500,
      cash: 40_000,
      positionsValue: 59_500,
      pnlPct: -0.005,
    });
    expect(second?.accountId).toBe(account.id);
    expect(second?.date).toBe("2026-01-05");
    expect(second?.nav).toBe(99_500);
    expect(second?.pnlPct).toBeCloseTo(-0.005, 12);
    expect(second?.createdAt).toBe(first?.createdAt);

    // Exactly one row for the day, proven through the public read.
    await expect(listPaperNav(db, account.id)).resolves.toEqual([second]);
  });

  it("returns null instead of writing orphan NAV rows", async () => {
    await expect(
      upsertPaperNav(db, "missing-account", { date: "2026-01-05", nav: 1 }),
    ).resolves.toBe(null);
  });

  it("rejects malformed dates and negative NAV before touching the database", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "nav-validation",
      name: "NAV validation",
      initialCapital: 10_000,
    });
    await expect(
      upsertPaperNav(db, account.id, { date: "05/01/2026", nav: 10_000 }),
    ).rejects.toThrow(/date/);
    await expect(upsertPaperNav(db, account.id, { date: "2026-01-06", nav: -1 })).rejects.toThrow(
      /nav/,
    );
  });

  it("lists the NAV series ascending regardless of insertion order, with range and paging", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "nav-order",
      name: "NAV order",
      initialCapital: 100_000,
    });

    // Inserted deliberately out of order: the query owns the ordering.
    for (const [date, nav] of [
      ["2026-02-03", 103_000],
      ["2026-02-01", 101_000],
      ["2026-02-04", 104_000],
      ["2026-02-02", 102_000],
    ] as const) {
      await upsertPaperNav(db, account.id, { date, nav });
    }

    const series = await listPaperNav(db, account.id);
    expect(series.map((point) => point.date)).toEqual([
      "2026-02-01",
      "2026-02-02",
      "2026-02-03",
      "2026-02-04",
    ]);

    const ranged = await listPaperNav(db, account.id, { from: "2026-02-02", to: "2026-02-03" });
    expect(ranged.map((point) => point.date)).toEqual(["2026-02-02", "2026-02-03"]);

    const firstTwo = await listPaperNav(db, account.id, { limit: 2 });
    expect(firstTwo.map((point) => point.date)).toEqual(["2026-02-01", "2026-02-02"]);

    // The gate reads "the last N days" but always receives a forward series.
    const recent = await listRecentPaperNav(db, account.id, 2);
    expect(recent.map((point) => point.date)).toEqual(["2026-02-03", "2026-02-04"]);
  });

  it("enforces the (accountId, date) primary key on direct inserts", async () => {
    const account = await createPaperAccount(db, {
      strategyId: "nav-unique",
      name: "NAV unique",
      initialCapital: 100_000,
    });
    await upsertPaperNav(db, account.id, { date: "2026-03-02", nav: 100_000 });

    // A bypassing writer cannot duplicate the day: the primary key is the backstop.
    await expect(
      db.insert(paperNav).values({
        accountId: account.id,
        date: "2026-03-02",
        nav: 1,
        cash: 1,
        positionsValue: 0,
        pnlPct: 0,
      }),
    ).rejects.toThrow();
  });
});

describe("paper fills", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];
  let accountId: string;

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
    const account = await createPaperAccount(db, {
      strategyId: "fills",
      name: "Fills book",
      initialCapital: 500_000,
    });
    accountId = account.id;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("appends fills priced from qty × price and lists them oldest first", async () => {
    const buy = await appendPaperFill(db, accountId, {
      date: "2026-04-02",
      symbol: "600519.SH",
      side: "buy",
      qty: 100,
      price: 1_600,
      fee: 8,
    });
    const sell = await appendPaperFill(db, accountId, {
      date: "2026-04-01",
      symbol: "600519.SH",
      side: "sell",
      qty: 50,
      price: 1_650,
      fee: 4,
      notional: 82_000,
    });

    expect(buy?.notional).toBe(160_000);
    expect(buy?.fee).toBe(8);
    expect(sell?.notional).toBe(82_000); // explicit notional wins
    expect(sell?.side).toBe("sell");
    expect(sell?.createdAt).toBeTruthy();

    const all = await listPaperFills(db, accountId);
    expect(all.map((fill) => fill.date)).toEqual(["2026-04-01", "2026-04-02"]);

    const byDate = await listPaperFills(db, accountId, { date: "2026-04-02" });
    expect(byDate.map((fill) => fill.id)).toEqual([buy?.id]);
  });

  it("returns null for a fill on an unknown account", async () => {
    await expect(
      appendPaperFill(db, "missing-account", {
        date: "2026-04-02",
        symbol: "X",
        side: "buy",
        qty: 1,
        price: 1,
      }),
    ).resolves.toBeNull();
  });

  it("rejects non-positive quantities, prices and fees before writing", async () => {
    for (const patch of [{ qty: 0 }, { price: -1 }, { fee: -0.01 }]) {
      await expect(
        appendPaperFill(db, accountId, {
          date: "2026-04-03",
          symbol: "600519.SH",
          side: "buy",
          qty: 1,
          price: 1_600,
          ...patch,
        }),
      ).rejects.toThrow();
    }
  });

  it("enforces the side CHECK on direct inserts", async () => {
    await expect(
      db.insert(paperFills).values({
        accountId,
        date: "2026-04-04",
        symbol: "600519.SH",
        // Deliberately outside the union to prove the database CHECK, not just TS.
        side: "hold" as never,
        qty: 1,
        price: 1,
        notional: 1,
        fee: 0,
      }),
    ).rejects.toThrow();
  });

  it("cascades NAV and fills when the account is deleted", async () => {
    const temporary = await createPaperAccount(db, {
      strategyId: "cascade",
      name: "Cascade book",
      initialCapital: 10_000,
    });
    await upsertPaperNav(db, temporary.id, { date: "2026-05-01", nav: 10_000 });
    await appendPaperFill(db, temporary.id, {
      date: "2026-05-01",
      symbol: "600519.SH",
      side: "buy",
      qty: 1,
      price: 1_600,
    });

    await db.delete(paperAccounts).where(eq(paperAccounts.id, temporary.id));

    await expect(listPaperNav(db, temporary.id)).resolves.toEqual([]);
    await expect(listPaperFills(db, temporary.id)).resolves.toEqual([]);
  });
});
