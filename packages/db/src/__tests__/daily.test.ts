import type { DailyPlanItem, UpsertDailyReviewInput } from "@epoch/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { getDailyReviewByDate, listDailyReviews, upsertDailyReview } from "../repositories/daily";
import { users } from "../schema";

/**
 * Integration tests against a real migrated SQLite database (in memory).
 *
 * No mocks: the point is to prove the composite unique constraint, the
 * `ON CONFLICT` upsert and the jsonb round-trip actually work together.
 *
 * The conflict key is `(review_date, author_id)` with `NULLS NOT DISTINCT`, so
 * the tests cover both halves of that contract: two owners keep their own row
 * for the same day, and an ownerless row (`author_id IS NULL`) is still unique
 * per day instead of accumulating one row per anonymous save.
 *
 * The owner tests use real `users` rows because `author_id` is a foreign key,
 * and they prove the read-side policy: an owner-scoped read returns the user's
 * own row plus the ownerless "system" rows, a user's row shadows the system row
 * of the same date, and one user's private row is never visible to another.
 * Reads without an owner scope keep the legacy behaviour and see every row.
 */

const PLAN: DailyPlanItem[] = [
  {
    kind: "index",
    label: "SSE Composite holds above 3,250",
    detail: "Breadth must confirm the index level.",
    symbol: "000001.SH",
    level: 3250,
  },
  {
    kind: "watchlist",
    label: "600519.SH triggers on volume",
    detail: "",
    symbol: "600519.SH",
    level: null,
  },
];

function reviewInput(
  reviewDate: string,
  hits = "breadth held above the level all session",
): UpsertDailyReviewInput {
  return {
    reviewDate,
    market: "cn",
    plan: PLAN,
    review: {
      hits,
      misses: "",
      deviation: "",
      constraints: "no new positions into the close",
    },
  };
}

/** Rows for one trading day, regardless of owner. */
async function rowsForDay(db: DatabaseHandle["db"], day: string) {
  const rows = await listDailyReviews(db, { limit: 500, offset: 0 });
  return rows.filter((row) => row.reviewDate === day);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("daily reviews", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
    // Real rows because `author_id` is a foreign key to `users`.
    await db.insert(users).values([
      { id: "daily-owner-a", name: "Daily Owner A", email: "daily-a@example.com" },
      { id: "daily-owner-b", name: "Daily Owner B", email: "daily-b@example.com" },
      { id: "daily-owner-c", name: "Daily Owner C", email: "daily-c@example.com" },
    ]);
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("upserts one ownerless row per date and replaces the plan and review on conflict", async () => {
    const day = "2026-01-05";
    const first = await upsertDailyReview(db, reviewInput(day));

    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.reviewDate).toBe(day);
    expect(first.market).toBe("cn");
    expect(first.authorId).toBeNull();
    expect(first.plan).toEqual(PLAN);
    expect(first.review.hits).toContain("breadth held");
    expect(first.createdAt).toBeTruthy();
    expect(first.updatedAt).toBeTruthy();

    // A real second anonymous write, milliseconds later: the conflict must
    // update, not insert. `createdAt` is preserved and `updatedAt` moves
    // forward. This is the null-owner half of the unique key: without
    // `NULLS NOT DISTINCT`-style semantics: the repository resolves the
    // ownerless row itself (SQLite unique indexes treat NULLs as distinct), so
    // this must update rather than insert a second row.
    await sleep(5);
    const second = await upsertDailyReview(db, {
      reviewDate: day,
      market: "cn",
      plan: [],
      review: {
        hits: "",
        misses: "breadth faded in the afternoon",
        deviation: "gap down ignored the plan",
        constraints: "half size until breadth recovers",
      },
    });

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
    expect(second.plan).toEqual([]);
    expect(second.review.misses).toContain("breadth faded");

    // The conflict key really is unique for ownerless rows too: exactly one
    // null-owner row for this date.
    await expect(rowsForDay(db, day)).resolves.toHaveLength(1);
    await expect(getDailyReviewByDate(db, day)).resolves.toEqual(second);
  });

  it("returns null for a date that has not been reviewed", async () => {
    await expect(getDailyReviewByDate(db, "2026-01-06")).resolves.toBeNull();
  });

  it("lists reviews newest first and applies limit and offset", async () => {
    // Inserted out of order on purpose: the query, not the writer, owns the order.
    for (const day of ["2026-01-08", "2026-01-07", "2026-01-09"]) {
      await upsertDailyReview(db, reviewInput(day));
    }

    const all = await listDailyReviews(db, { limit: 100, offset: 0 });
    const dates = all.map((row) => row.reviewDate);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(dates[0]).toBe("2026-01-09");
    expect(dates).toEqual(expect.arrayContaining(["2026-01-05", "2026-01-07", "2026-01-08"]));

    const firstPage = await listDailyReviews(db, { limit: 2, offset: 0 });
    const secondPage = await listDailyReviews(db, { limit: 2, offset: 2 });
    expect(firstPage).toHaveLength(2);
    expect(secondPage).toHaveLength(2);
    expect([...firstPage, ...secondPage].map((row) => row.reviewDate)).toEqual(dates.slice(0, 4));

    // Defaults keep an unfiltered list bounded but useful.
    expect((await listDailyReviews(db)).length).toBeGreaterThanOrEqual(4);
  });

  it("rejects invalid input with the core contract before touching the database", async () => {
    const badDate = {
      reviewDate: "05/01/2026",
    } as unknown as UpsertDailyReviewInput;
    await expect(upsertDailyReview(db, badDate)).rejects.toThrow();

    const badPlan = {
      reviewDate: "2026-01-10",
      plan: [{ kind: "not-a-kind", label: "nope" }],
    } as unknown as UpsertDailyReviewInput;
    await expect(upsertDailyReview(db, badPlan)).rejects.toThrow();

    await expect(getDailyReviewByDate(db, "2026-01-10")).resolves.toBeNull();
  });

  it("keeps two owners on the same day in separate rows instead of overwriting one", async () => {
    const day = "2026-02-01";

    const savedA = await upsertDailyReview(db, {
      ...reviewInput(day, "A: breadth held"),
      authorId: "daily-owner-a",
    });
    const savedB = await upsertDailyReview(db, {
      ...reviewInput(day, "B: breadth faded"),
      authorId: "daily-owner-b",
    });

    // Different rows, each keeping its own content...
    expect(savedA.authorId).toBe("daily-owner-a");
    expect(savedB.authorId).toBe("daily-owner-b");
    expect(savedB.id).not.toBe(savedA.id);
    expect(savedA.review.hits).toContain("A: breadth held");
    expect(savedB.review.hits).toContain("B: breadth faded");

    // ...and both rows genuinely coexist for the same trading day.
    await expect(rowsForDay(db, day)).resolves.toHaveLength(2);

    // Each owner reads back their own review by date.
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-a" })).resolves.toEqual(
      savedA,
    );
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-b" })).resolves.toEqual(
      savedB,
    );
  });

  it("updates only the saving owner's row on a second same-day upsert", async () => {
    const day = "2026-02-03";

    const firstA = await upsertDailyReview(db, {
      ...reviewInput(day, "first A"),
      authorId: "daily-owner-a",
    });
    const firstB = await upsertDailyReview(db, {
      ...reviewInput(day, "first B"),
      authorId: "daily-owner-b",
    });

    await sleep(5);
    const secondA = await upsertDailyReview(db, {
      ...reviewInput(day, "second A"),
      authorId: "daily-owner-a",
    });

    // A's rewrite lands on A's own row: same id, original createdAt, newer
    // updatedAt, replaced content.
    expect(secondA.id).toBe(firstA.id);
    expect(secondA.createdAt).toBe(firstA.createdAt);
    expect(Date.parse(secondA.updatedAt)).toBeGreaterThan(Date.parse(firstA.updatedAt));
    expect(secondA.review.hits).toBe("second A");

    // B's row is untouched by A's second save, and the day still has one row
    // per owner — A's rewrite must not append a third row.
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-b" })).resolves.toEqual(
      firstB,
    );
    await expect(rowsForDay(db, day)).resolves.toHaveLength(2);
  });

  it("only returns a review to the owner it belongs to", async () => {
    const day = "2026-02-04";
    const saved = await upsertDailyReview(db, {
      ...reviewInput(day, "private to A"),
      authorId: "daily-owner-a",
    });

    // The owner can read the day back by date...
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-a" })).resolves.toEqual(
      saved,
    );

    // ...another user gets null / a list without someone else's plan. The list
    // may still contain ownerless system rows from earlier tests, so it is
    // checked by date rather than by emptiness.
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-c" })).resolves.toBeNull();
    const listedForC = await listDailyReviews(db, { userId: "daily-owner-c", limit: 500 });
    expect(listedForC.map((row) => row.reviewDate)).not.toContain(day);

    // The unfiltered read keeps the legacy behaviour for admin/backfill callers
    // (this day has exactly one row, so it is unambiguous).
    await expect(getDailyReviewByDate(db, day)).resolves.toEqual(saved);
  });

  it("falls back to the ownerless system review for owner-scoped reads", async () => {
    const day = "2026-03-02";
    const system = await upsertDailyReview(db, reviewInput(day, "system demo review"));
    expect(system.authorId).toBeNull();

    // Ownerless rows (anonymous demo writes, or reviews predating ownership) are
    // shared reference data: every signed-in user can still read the day.
    for (const userId of ["daily-owner-a", "daily-owner-b"]) {
      await expect(getDailyReviewByDate(db, day, { userId })).resolves.toEqual(system);
      const listed = await listDailyReviews(db, { userId, limit: 500 });
      expect(listed.filter((row) => row.reviewDate === day)).toEqual([system]);
    }

    // The legacy unscoped read sees the same single row.
    await expect(getDailyReviewByDate(db, day)).resolves.toEqual(system);
  });

  it("lets the user's own review shadow the system review for the same day", async () => {
    const day = "2026-03-03";
    const system = await upsertDailyReview(db, reviewInput(day, "system: breadth held"));
    const savedA = await upsertDailyReview(db, {
      ...reviewInput(day, "A: breadth faded"),
      authorId: "daily-owner-a",
    });

    // A's own row wins over the system row...
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-a" })).resolves.toEqual(
      savedA,
    );

    // ...and the date appears exactly once in A's list, not twice.
    const listedA = await listDailyReviews(db, { userId: "daily-owner-a", limit: 500 });
    expect(listedA.filter((row) => row.reviewDate === day)).toEqual([savedA]);

    // Shadowing is per user: B still sees the system row for the day.
    const listedB = await listDailyReviews(db, { userId: "daily-owner-b", limit: 500 });
    expect(listedB.filter((row) => row.reviewDate === day)).toEqual([system]);
    await expect(getDailyReviewByDate(db, day, { userId: "daily-owner-b" })).resolves.toEqual(
      system,
    );
  });

  it("keeps one user's private review invisible to another while system rows stay visible", async () => {
    const sharedDay = "2026-03-04";
    const privateDay = "2026-03-05";
    const system = await upsertDailyReview(db, reviewInput(sharedDay, "system: shared"));
    const savedA = await upsertDailyReview(db, {
      ...reviewInput(sharedDay, "A: private"),
      authorId: "daily-owner-a",
    });
    const savedAOnly = await upsertDailyReview(db, {
      ...reviewInput(privateDay, "A: only A"),
      authorId: "daily-owner-a",
    });

    // B reads the shared day through the system fallback, never through A's row.
    const readByB = await getDailyReviewByDate(db, sharedDay, { userId: "daily-owner-b" });
    expect(readByB).toEqual(system);
    expect(readByB).not.toEqual(savedA);

    // A's owner-only day has no system row, so B gets nothing for it.
    await expect(
      getDailyReviewByDate(db, privateDay, { userId: "daily-owner-b" }),
    ).resolves.toBeNull();
    const listedB = await listDailyReviews(db, { userId: "daily-owner-b", limit: 500 });
    const datesB = listedB.map((row) => row.reviewDate);
    expect(datesB).not.toContain(privateDay);
    expect(datesB).toContain(sharedDay);
    expect(listedB.find((row) => row.reviewDate === sharedDay)).toEqual(system);

    // A sees both of its own rows; neither is shadowed for its owner.
    await expect(getDailyReviewByDate(db, sharedDay, { userId: "daily-owner-a" })).resolves.toEqual(
      savedA,
    );
    await expect(
      getDailyReviewByDate(db, privateDay, { userId: "daily-owner-a" }),
    ).resolves.toEqual(savedAOnly);
  });

  it("keeps the legacy unscoped reads returning every owner's rows", async () => {
    const day = "2026-03-06";
    const system = await upsertDailyReview(db, reviewInput(day, "system: demo"));
    const savedA = await upsertDailyReview(db, {
      ...reviewInput(day, "A: own row"),
      authorId: "daily-owner-a",
    });
    const savedB = await upsertDailyReview(db, {
      ...reviewInput(day, "B: own row"),
      authorId: "daily-owner-b",
    });

    // No scope is the admin/backfill path: it still sees every row, exactly as
    // before ownership tightening. The single-day read is arbitrary among the
    // owners of that day, as documented.
    const legacyRead = await getDailyReviewByDate(db, day);
    expect(legacyRead?.reviewDate).toBe(day);
    expect([null, "daily-owner-a", "daily-owner-b"]).toContain(legacyRead?.authorId ?? null);

    const legacyList = await listDailyReviews(db, { limit: 500 });
    const ids = legacyList.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining([system.id, savedA.id, savedB.id]));

    // Pagination still applies to the raw legacy rows (dates are the ordering
    // key, so they are the stable part to compare across two queries).
    const firstPage = await listDailyReviews(db, { limit: 2, offset: 0 });
    expect(firstPage.map((row) => row.reviewDate)).toEqual(
      legacyList.slice(0, 2).map((row) => row.reviewDate),
    );
  });
});
