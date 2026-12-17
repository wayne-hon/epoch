import { createDatabase } from "@epoch/db";
import { expect, it, vi } from "vitest";
import { batchPlans, plans, savePlan } from "../jobs/plans";
import { eventDay } from "./events";

it("persists independent batch overrides and pauses periodic work", async () => {
  const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  try {
    const { db } = handle;
    const template = "daily.candles";
    const id = await savePlan(db, { template, at: "18:00", enabled: false });
    const jobs = batchPlans(await plans(db));
    expect(jobs.find((j) => j.id === id)).toMatchObject({
      enabled: false,
      schedule: { at: "18:00" },
    });
    expect(jobs.find((j) => j.id === template)?.enabled).toBe(true);
    const observe = registerSystemJob(
      db,
      { id: "test", at: "5s", title: "test", description: "test", enabled: true, seconds: 5 },
      vi.fn(),
    );
    await savePlan(db, { id: "test", template: "test", enabled: false });
    const work = vi.fn(async () => 1);
    await observe(work);
    expect(work).not.toHaveBeenCalled();
  } finally {
    await handle.close();
  }
});

import { registerSystemJob } from "./system";

it("shares a ledger without repeating work or flooding it with cache ticks", async () => {
  const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  try {
    const { db } = handle;
    const job = {
      id: "probe.test",
      title: "Probe",
      description: "test",
      at: "60 min",
      enabled: true,
    };
    const warn = vi.fn();
    const observe = registerSystemJob(db, job, warn);
    expect(() => registerSystemJob(db, job, warn)).toThrow("Duplicate");
    const work = vi.fn(async () => 42);
    expect(await observe(work)).toBe(42);
    expect(work).toHaveBeenCalledTimes(1);
    await expect(
      observe(async () => {
        throw new Error("private detail");
      }),
    ).rejects.toThrow("private detail");
    const warm = registerSystemJob(db, { ...job, id: "warm", aggregate: true }, warn);
    await warm(work);
    const day = await eventDay(
      db,
      null,
      new Date(Date.now() + 28800000).toISOString().slice(0, 10),
    );
    expect(day.events.map((e) => e.status).sort()).toEqual(["failed", "ok", "running", "running"]);
    expect(day.tasks.find((t) => t.id === "warm")?.stats?.ok).toBe(1);
    expect(JSON.stringify(day)).not.toContain("private detail");
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await handle.close();
  }
});
