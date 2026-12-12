import { count } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { appendAudit, listAudit } from "../repositories/audit";
import { auditLog } from "../schema/audit";

/**
 * Integration tests for the append-only audit log.
 *
 * These prove the storage contract (JSON payload round-trip, ISO timestamps,
 * filters, ordering, paging) and, just as importantly, the *shape* of the
 * repository: only `appendAudit` and `listAudit` exist, so there is no code path
 * that can rewrite history.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("audit log", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("appends an attributable entry and returns it", async () => {
    const entry = await appendAudit(db, {
      actorId: "user-1",
      action: "experiment.validate",
      entity: "experiment",
      entityId: "exp-1",
      payload: { trialId: "trial-1", dsr: 0.42, nested: { sharpe: 1.1 } },
      requestId: "req-1",
    });

    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entry.actorId).toBe("user-1");
    expect(entry.action).toBe("experiment.validate");
    expect(entry.entity).toBe("experiment");
    expect(entry.entityId).toBe("exp-1");
    expect(entry.payload).toEqual({ trialId: "trial-1", dsr: 0.42, nested: { sharpe: 1.1 } });
    expect(entry.requestId).toBe("req-1");
    expect(entry.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("records system writes with a null actor and no payload", async () => {
    const entry = await appendAudit(db, {
      action: "registry.register",
      entity: "experiment_registry",
    });
    expect(entry.actorId).toBeNull();
    expect(entry.entityId).toBeNull();
    expect(entry.payload).toBeNull();
    expect(entry.requestId).toBeNull();
  });

  it("filters by entity, entityId, action and actor", async () => {
    await appendAudit(db, {
      actorId: "filter-user",
      action: "strategy.transition",
      entity: "strategy",
      entityId: "sma-cross",
      payload: { from: "draft", to: "probation" },
    });
    await appendAudit(db, {
      actorId: "filter-user",
      action: "strategy.bury",
      entity: "strategy",
      entityId: "sma-cross",
      payload: { reasonCode: "cost" },
    });
    await appendAudit(db, {
      actorId: "other-user",
      action: "strategy.transition",
      entity: "strategy",
      entityId: "momentum",
    });

    const forStrategy = await listAudit(db, { entity: "strategy", entityId: "sma-cross" });
    expect(forStrategy.map((row) => row.action).sort()).toEqual([
      "strategy.bury",
      "strategy.transition",
    ]);
    expect(forStrategy.every((row) => row.entityId === "sma-cross")).toBe(true);

    const writes = await listAudit(db, { action: "strategy.transition" });
    expect(writes.map((row) => row.entityId).sort()).toEqual(["momentum", "sma-cross"]);

    const byActor = await listAudit(db, { actorId: "filter-user" });
    expect(byActor).toHaveLength(2);

    await expect(listAudit(db, { entity: "strategy", entityId: "missing" })).resolves.toEqual([]);
  });

  it("lists newest first and pages with limit/offset", async () => {
    await sleep(3);
    await appendAudit(db, { action: "order.first", entity: "order" });
    await sleep(3);
    await appendAudit(db, { action: "order.second", entity: "order" });
    await sleep(3);
    await appendAudit(db, { action: "order.third", entity: "order" });

    const all = await listAudit(db, { entity: "order" });
    expect(all.map((row) => row.action)).toEqual(["order.third", "order.second", "order.first"]);

    const page = await listAudit(db, { entity: "order", limit: 1, offset: 1 });
    expect(page.map((row) => row.action)).toEqual(["order.second"]);
  });

  it("rejects entries that could not be filtered, and never grows on bad input", async () => {
    const [before] = await db.select({ value: count() }).from(auditLog);
    await expect(appendAudit(db, { action: "   ", entity: "experiment" })).rejects.toThrow(
      /action/,
    );
    await expect(appendAudit(db, { action: "x", entity: "" })).rejects.toThrow(/entity/);
    const [after] = await db.select({ value: count() }).from(auditLog);
    expect(after?.value).toBe(before?.value);
  });

  it("exposes append + list only (no update/delete path)", async () => {
    const repository = await import("../repositories/audit");
    expect(
      Object.keys(repository)
        .filter((key) => key !== "default")
        .sort(),
    ).toEqual(["appendAudit", "listAudit"]);
  });
});
