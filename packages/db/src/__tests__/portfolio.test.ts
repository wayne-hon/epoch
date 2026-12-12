import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import {
  DEFAULT_PORTFOLIO_NAME,
  getLatestPortfolioSnapshot,
  getPortfolioSnapshot,
  listPortfolioSnapshots,
  upsertPortfolioSnapshot,
} from "../repositories/portfolio";
import { portfolioSnapshots } from "../schema";

/**
 * Integration tests against a real migrated SQLite database (in memory).
 *
 * They prove the contract the team wiring depends on: `(asOf, name)` is one row
 * per book per trading day (upsert, not append), `createdAt` keeps recording when
 * the day first arrived, the "latest snapshot" read is the newest close across
 * books, and positions survive the JSON round trip with their optional fields.
 */

describe("portfolio snapshots", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("returns null for every read while the store is empty", async () => {
    await expect(getLatestPortfolioSnapshot(db)).resolves.toBeNull();
    await expect(getLatestPortfolioSnapshot(db, { name: "main" })).resolves.toBeNull();
    await expect(listPortfolioSnapshots(db)).resolves.toEqual([]);
    await expect(getPortfolioSnapshot(db, "does-not-exist")).resolves.toBeNull();
  });

  it("inserts a snapshot, normalizing symbols and keeping optional position fields", async () => {
    const result = await upsertPortfolioSnapshot(db, {
      asOf: "2026-01-05",
      name: "  main  ",
      nav: 1_000_000,
      cash: 50_000,
      positions: [
        { symbol: "  600519.sh  ", weight: 0.4, shares: 200, marketValue: 380_000 },
        { symbol: "300750.sz", weight: 0.3 },
      ],
      note: "  first close of the year  ",
    });

    expect(result.created).toBe(true);
    expect(result.snapshot.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.snapshot.asOf).toBe("2026-01-05");
    expect(result.snapshot.name).toBe("main");
    expect(result.snapshot.nav).toBe(1_000_000);
    expect(result.snapshot.cash).toBe(50_000);
    expect(result.snapshot.note).toBe("first close of the year");
    expect(Date.parse(result.snapshot.createdAt)).not.toBeNaN();
    // Symbols are canonical and unknown/optional values are not invented.
    expect(result.snapshot.positions).toEqual([
      { symbol: "600519.SH", weight: 0.4, shares: 200, marketValue: 380_000 },
      { symbol: "300750.SZ", weight: 0.3 },
    ]);

    await expect(getPortfolioSnapshot(db, result.snapshot.id)).resolves.toEqual(result.snapshot);
  });

  it("replaces a day in place and keeps the original createdAt", async () => {
    const first = await upsertPortfolioSnapshot(db, {
      asOf: "2026-01-06",
      name: "upsert",
      nav: 100_000,
      positions: [{ symbol: "600519.SH", weight: 0.5 }],
    });
    const second = await upsertPortfolioSnapshot(db, {
      asOf: "2026-01-06",
      name: "upsert",
      nav: 101_500,
      cash: 10_000,
      positions: [{ symbol: "600519.SH", weight: 0.6 }],
      note: "corrected close",
    });

    expect(second.created).toBe(false);
    expect(second.snapshot.id).toBe(first.snapshot.id);
    expect(second.snapshot.nav).toBe(101_500);
    expect(second.snapshot.cash).toBe(10_000);
    expect(second.snapshot.positions).toEqual([{ symbol: "600519.SH", weight: 0.6 }]);
    expect(second.snapshot.note).toBe("corrected close");
    // The row still says when the day first became evidence.
    expect(second.snapshot.createdAt).toBe(first.snapshot.createdAt);
    // Exactly one row for the day: proven through the list read.
    const listed = (await listPortfolioSnapshots(db, 100)).filter(
      (snapshot) => snapshot.asOf === "2026-01-06" && snapshot.name === "upsert",
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(second.snapshot);
  });

  it("defaults the name to the default book and cash to zero", async () => {
    const result = await upsertPortfolioSnapshot(db, {
      asOf: "2026-01-07",
      nav: 10_000,
      positions: [],
    });
    expect(result.created).toBe(true);
    expect(result.snapshot.name).toBe(DEFAULT_PORTFOLIO_NAME);
    expect(result.snapshot.cash).toBe(0);
    expect(result.snapshot.positions).toEqual([]);
    expect(result.snapshot.note).toBeNull();
  });

  it("keeps one row per book per day and reads the latest snapshot by asOf", async () => {
    const main = await upsertPortfolioSnapshot(db, {
      asOf: "2026-02-02",
      name: "main-book",
      nav: 200_000,
      positions: [{ symbol: "600519.SH", weight: 1 }],
    });
    const satellite = await upsertPortfolioSnapshot(db, {
      asOf: "2026-02-03",
      name: "satellite",
      nav: 50_000,
      positions: [{ symbol: "300750.SZ", weight: 1 }],
    });

    // Same day, different book: two independent rows.
    await upsertPortfolioSnapshot(db, {
      asOf: "2026-02-02",
      name: "satellite",
      nav: 49_000,
      positions: [{ symbol: "300750.SZ", weight: 1 }],
    });

    // Across books the newest close wins.
    await expect(getLatestPortfolioSnapshot(db)).resolves.toEqual(satellite.snapshot);
    // Pinned to a book it returns that book's newest close.
    await expect(getLatestPortfolioSnapshot(db, { name: "main-book" })).resolves.toEqual(
      main.snapshot,
    );
    await expect(getLatestPortfolioSnapshot(db, { name: "missing-book" })).resolves.toBeNull();
  });

  it("lists snapshots newest first and honours the limit", async () => {
    const dates = ["2026-03-02", "2026-03-04", "2026-03-03"];
    for (const asOf of dates) {
      await upsertPortfolioSnapshot(db, {
        asOf,
        name: "listing",
        nav: 1_000,
        positions: [],
      });
    }

    const all = await listPortfolioSnapshots(db, 100);
    const listing = all.filter((snapshot) => snapshot.name === "listing");
    expect(listing.map((snapshot) => snapshot.asOf)).toEqual([
      "2026-03-04",
      "2026-03-03",
      "2026-03-02",
    ]);

    const limited = await listPortfolioSnapshots(db, 2);
    expect(limited.map((snapshot) => snapshot.asOf)).toEqual(["2026-03-04", "2026-03-03"]);
  });

  it("enforces the (asOf, name) unique index on direct inserts", async () => {
    await upsertPortfolioSnapshot(db, {
      asOf: "2026-04-01",
      name: "unique-book",
      nav: 1_000,
      positions: [],
    });

    // A writer that bypasses the repository cannot duplicate the day: the unique
    // index is the backstop.
    await expect(
      db.insert(portfolioSnapshots).values({
        asOf: "2026-04-01",
        name: "unique-book",
        nav: 2_000,
        cash: 0,
        positions: [],
      }),
    ).rejects.toThrow();
  });

  it("rejects malformed snapshots before touching the database", async () => {
    const base = { asOf: "2026-05-01", name: "validation", nav: 1_000, positions: [] };

    await expect(upsertPortfolioSnapshot(db, { ...base, asOf: "05/01/2026" })).rejects.toThrow(
      /asOf/,
    );
    await expect(upsertPortfolioSnapshot(db, { ...base, nav: -1 })).rejects.toThrow(/nav/);
    await expect(upsertPortfolioSnapshot(db, { ...base, cash: -1 })).rejects.toThrow(/cash/);
    await expect(upsertPortfolioSnapshot(db, { ...base, name: "   " })).rejects.toThrow(/name/);
    await expect(
      upsertPortfolioSnapshot(db, {
        ...base,
        positions: [{ symbol: "600519.SH", weight: 1.5 }],
      }),
    ).rejects.toThrow(/weight/);
    await expect(
      upsertPortfolioSnapshot(db, {
        ...base,
        positions: [{ symbol: "600519.SH", weight: 0.5, shares: 0 }],
      }),
    ).rejects.toThrow(/shares/);
    await expect(
      upsertPortfolioSnapshot(db, {
        ...base,
        positions: [
          { symbol: "600519.SH", weight: 0.5 },
          { symbol: " 600519.sh ", weight: 0.5 },
        ],
      }),
    ).rejects.toThrow(/duplicate/);

    // Nothing invalid reached the store.
    await expect(getLatestPortfolioSnapshot(db, { name: "validation" })).resolves.toBeNull();
  });
});
