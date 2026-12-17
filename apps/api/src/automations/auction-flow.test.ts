import { createDatabase, schema } from "@epoch/db";
import { expect, it, vi } from "vitest";
import { configure, flowView, tickFlows } from "./auction-flow";
import type { ExecuteDeps } from "./service";

it("waits for coverage, runs once and retries only delivery", async () => {
  const handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  try {
    const db = handle.db;
    await db.insert(schema.users).values({
      id: "test",
      name: "test",
      email: "test@example.invalid",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.agentSessions).values({
      id: "session",
      userId: "test",
      model: "mock",
      provider: "mock",
      presetId: "dragon",
    });
    const createSession = vi.fn(async () => ({ id: "session" }));
    const agent = {
      createSession,
      prompt: vi.fn(),
      getSession: async () => ({
        running: false,
        messages: [{ role: "assistant", stopReason: "stop" }],
      }),
    } as unknown as ExecuteDeps["agent"];
    await configure(db, "test", { enabled: true, coverage: 90, notify: true }, agent);
    const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const quotes = Array.from({ length: 1000 }, (_, i) => ({
      symbol: `${600000 + i}.SH`,
      price: 10,
      volume: 10000,
      amount: 100000,
      prevClose: 9,
      time: "2026-12-14T09:25:02+08:00",
    }));
    const tick = (seconds: number) =>
      tickFlows(
        { db, agent },
        Date.parse("2026-12-14T09:25:00+08:00") + seconds * 1000,
        send,
        async () => ({ quotes }),
      );
    await tick(0);
    expect(agent.prompt).not.toHaveBeenCalled();
    await tick(30);
    await tick(60);
    await tick(90);
    await tick(120);
    await tick(150);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await flowView(db, "test")).runs[0]?.stage).toBe("delivered");
  } finally {
    await handle.close();
  }
});

it("freezes a prior-only pool, retries missing members and verifies in the original session", async () => {
  const h = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const { configureOverviewDatasourceClient } = await import("../services/market");
  const { eq } = await import("drizzle-orm");
  try {
    const db = h.db,
      date = "2026-12-14";
    await db
      .insert(schema.users)
      .values({ id: "test", name: "test", email: "test@example.invalid" });
    await db.insert(schema.agentSessions).values({
      id: "session",
      userId: "test",
      model: "mock",
      provider: "mock",
      presetId: "dragon",
    });
    const symbols = ["600001.SH", "600002.SH", "600003.SH"];
    await db.insert(schema.instruments).values(
      symbols.map((symbol) => ({
        id: symbol,
        symbol,
        name: symbol,
        market: "cn",
        assetClass: "equity" as const,
        currency: "CNY",
        exchange: "CN",
      })),
    );
    for (const d of ["2026-12-10", "2026-12-11"]) {
      const ts = new Date(`${d}T15:00:00+08:00`);
      await db.insert(schema.candles).values(
        symbols.map((instrumentId, i) => ({
          instrumentId,
          interval: "1d" as const,
          ts,
          ingestedAt: ts,
          open: 10,
          high: 11,
          low: 9,
          close: d === "2026-12-11" ? [11, 9, 10][i]! : 10,
          volume: 10000,
        })),
      );
    }

    const messages: unknown[] = [];
    const prompt = vi.fn(async (_id: string, content: string) => {
      messages.push(
        { role: "user", content },
        {
          role: "assistant",
          id: `answer${messages.length}`,
          stopReason: "stop",
          content: [{ type: "text", text: "假设：强组领先平组。\n追加：600004.SH" }],
        },
      );
    });
    const agent = {
      createSession: vi.fn(async () => ({ id: "session" })),
      prompt,
      rollover: vi.fn(async (_id: string, _owner: string, summary: string) => {
        messages.splice(0, messages.length, { role: "summary", summary });
      }),
      getSession: async () => ({ running: false, messages }),
    } as unknown as ExecuteDeps["agent"];
    await configure(
      db,
      "test",
      { enabled: true, focused: true, coverage: 75, notify: false },
      agent,
    );
    const run = vi.fn(async (_id: string, params?: Record<string, unknown>) => {
      const pool = params?.symbols as string[];
      return {
        data: {
          quotes: pool
            .filter((s) => pool.length === 1 || s !== "600004.SH")
            .map((symbol) => ({
              symbol,
              open: 10,
              high: 10,
              low: 10,
              price: 10,
              prevClose: 9,
              amount: 10000,
              volume: 1000,
              time: `${date}T09:25:01+08:00`,
            })),
        },
      };
    });
    configureOverviewDatasourceClient({ run });
    const tick = (time: string, d = date) =>
      tickFlows({ agent, db }, Date.parse(`${d}T${time}+08:00`));
    await tick("09:00:00", "2026-12-13");
    expect(prompt).not.toHaveBeenCalled();
    await Promise.all([tick("09:00:00"), tick("09:00:00")]);
    await tick("09:01:00");
    expect((await flowView(db, "test")).runs[0]).toMatchObject({
      size: 4,
      stage: "waiting",
      frozenAt: expect.any(Number),
    });
    await tick("09:24:59");
    expect(run).not.toHaveBeenCalled();
    await tick("09:25:05");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect((await flowView(db, "test")).runs[0]).toMatchObject({ stage: "waiting", observed: 75 });
    await tick("09:25:36");
    await tick("09:26:00");
    expect(run.mock.calls.map((c) => c[1]?.symbols)).toEqual([
      [...symbols, "600004.SH"],
      ["600004.SH"],
    ]);
    expect(agent.createSession).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt.mock.calls[1]?.[1]).toContain("实时覆盖 100%");
    expect((await flowView(db, "test")).runs[0]?.stage).toBe("completed");
    const next = "2026-12-15";
    const ts = new Date(`${date}T15:00:00+08:00`);
    await db.insert(schema.candles).values(
      symbols.map((instrumentId, i) => ({
        instrumentId,
        interval: "1d" as const,
        ts,
        ingestedAt: ts,
        open: 10,
        high: 12,
        low: 8,
        close: [12, 8, 10][i]!,
        volume: 10000,
      })),
    );
    await tick("09:00:03", next);
    await tick("09:01:00", next);
    expect(agent.rollover).toHaveBeenCalledWith(
      "session",
      "test",
      expect.stringContaining("最近有效研究 2026-12-14"),
    );
    expect(agent.rollover).toHaveBeenCalledWith(
      "session",
      "test",
      expect.stringContaining("开至收20.00%"),
    );
    expect((await flowView(db, "test")).runs[0]).toMatchObject({
      stage: "waiting",
      session: "session",
    });
    expect(agent.createSession).toHaveBeenCalledTimes(1);
    await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, "session"));
    expect((await flowView(db, "test")).runs[0]).toMatchObject({ session: null, size: null });
    await tick("09:25:01", "2026-12-15");
    expect((await flowView(db, "test")).enabled).toBe(false);
    expect(prompt).toHaveBeenCalledTimes(3);
  } finally {
    configureOverviewDatasourceClient(null);
    await h.close();
  }
});
