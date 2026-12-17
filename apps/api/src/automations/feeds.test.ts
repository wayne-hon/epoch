import {
  createDatasourceClient,
  registerBuiltinEndpoints,
  requestTimeout,
} from "@epoch/datasource";
import { createDatabase, traceLoop } from "@epoch/db";
import { expect, it, vi } from "vitest";
import { JOB_DEFINITIONS } from "../jobs/definitions";
import { nextDueAt } from "../jobs/scheduler";
import { eventDay } from "./events";
import { feedCalendar, saveFeed, tickFeeds } from "./feeds";

const at = (s: string) => Date.parse(`${s}+08:00`);
const now = at("2026-12-17T03:30:00");
const profile = { doc: 33, enabled: true, params: { symbol: "600519.SH" } };
const create = () => createDatabase({ url: "sqlite://:memory:", migrate: true });
it("uses Shanghai publication end, calendar Saturdays, and no unauthorised products", async () => {
  const h = await create();
  try {
    const { feeds } = await feedCalendar(h.db, "2026-12-19", true);
    const by = (doc: number) => feeds.find((f) => "doc" in f && f.doc === doc);
    expect(feeds.filter((f) => f.provider === "biying")).toHaveLength(190);
    expect(by(5)).toMatchObject({ weekly: true, due: at("2026-12-19T11:00:00") });
    expect(by(249)).toMatchObject({ at: "01:00" });
    expect(by(33)).toMatchObject({ at: "03:30" });
    expect(by(247)).toMatchObject({ at: "15:30", until: "17:10", due: at("2026-12-19T17:10:00") });
    expect(by(313)).toBeUndefined();
    expect(by(291)).toBeUndefined();
    expect(by(54)).toMatchObject({ seconds: 60, due: null });
    expect(requestTimeout("cn.market.by_109")).toBe(180000);
    expect(requestTimeout("cn.equity.quote_biying")).toBe(20000);
    const weekly = JOB_DEFINITIONS.find((j) => j.id === "weekly.industries")!;
    expect(nextDueAt(weekly, new Date(now))).toBe(at("2026-12-19T11:10:00"));
  } finally {
    await h.close();
  }
});
it("claims once across concurrent ticks, pauses, and never stores parameter values in public events", async () => {
  const h = await create();
  try {
    const refresh = vi.fn(async () => ({ rows: 1, truncated: false }));
    for (const body of [
      { ...profile, doc: 313 },
      { ...profile, doc: 54 },
      { ...profile, params: { ...profile.params, url: "https://example.invalid" } },
    ])
      expect(await saveFeed(h.db, body, now - 5000)).toBeNull();
    const id = await saveFeed(h.db, profile, now - 5000);
    expect(id).toBeTruthy();
    await tickFeeds(h.db, () => now - 1, refresh);
    expect(refresh).not.toHaveBeenCalled();
    await Promise.all([tickFeeds(h.db, () => now, refresh), tickFeeds(h.db, () => now, refresh)]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith("cn.equity.profile_biying", profile.params);
    const day = await eventDay(h.db, null, "2026-12-17");
    expect(day.events.map((e) => e.status).sort()).toEqual(["ok", "running"]);
    expect(JSON.stringify(day.events)).not.toContain("600519");
    expect(JSON.stringify(await feedCalendar(h.db, "2026-12-17", false))).not.toContain("600519");
    await saveFeed(h.db, { ...profile, enabled: false }, now + 1);
    await tickFeeds(h.db, () => now + 86400000, refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    await h.close();
  }
});
it("distinguishes failed, empty and partial refreshes from success and does not backfill new bindings", async () => {
  const h = await create();
  try {
    for (const symbol of ["600001.SH", "600002.SH", "600003.SH"])
      await saveFeed(h.db, { ...profile, params: { symbol } }, now - 1000);
    await saveFeed(h.db, profile, now + 1000);
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(Error("private"))
      .mockResolvedValueOnce({ rows: 0 })
      .mockResolvedValueOnce({ rows: 1, truncated: true });
    await tickFeeds(h.db, () => now + 2000, refresh);
    expect(refresh).toHaveBeenCalledTimes(3);
    const day = await eventDay(h.db, null, "2026-12-17");
    expect(day.events.map((e) => e.status).sort()).toEqual([
      "empty",
      "failed",
      "partial",
      "running",
      "running",
      "running",
    ]);
    expect(JSON.stringify(day)).not.toContain("private");
  } finally {
    await h.close();
  }
});
it("persists actual vendor reads once, coalesces cache hits and keeps loop counts distinct", async () => {
  registerBuiltinEndpoints();
  vi.stubEnv("BY_API_KEY", "fixture-private");
  const h = await createDatabase({ url: "sqlite://:memory:", migrate: true, traceFeeds: true });
  try {
    const transport = vi.fn(
      async () => new Response(JSON.stringify([{ dm: "sample", mc: "test" }])),
    );
    const c = createDatasourceClient({
      governor: false,
      fetchImpl: transport,
      env: { BY_API_KEY: "fixture-private" },
    });
    await c.refreshFeed("cn.equity.by_34", profile.params);
    await c.run("cn.equity.by_34", profile.params);
    await c.run("equity.by_34.cn", profile.params);
    expect(transport).toHaveBeenCalledTimes(1);
    await c.run("cn.equity.by_34", profile.params, { cache: false });
    const ms = Date.now();
    for (let i = 0; i < 2; i++) traceLoop(h.db, "cache.test", "ok", ms - 5, ms);
    const day = await eventDay(h.db, null, new Date(ms + 28800000).toISOString().slice(0, 10));
    expect(day.events.filter((e) => e.kind === "feed")).toHaveLength(2);
    expect(day.events.find((e) => e.kind === "loop")).toMatchObject({ count: 2, duration: 5 });
    expect(JSON.stringify(day)).not.toContain("fixture-private");
    expect(JSON.stringify(day.events)).not.toContain("600519");
  } finally {
    vi.unstubAllEnvs();
    await h.close();
  }
});
