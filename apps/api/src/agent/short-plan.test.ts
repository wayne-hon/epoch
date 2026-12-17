import { reportSchema } from "@epoch/agent/report";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { configureOverviewDatasourceClient } from "../services/market";
import { shortPlanTool } from "./short-plan";

let handle: DatabaseHandle;
const date = "2026-12-14",
  prior = "2026-12-11",
  symbol = "002242.SZ";
const setTime = (day: string, hour: string) =>
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(`${day}T${hour}:00+08:00`));
const freeze = `冻结预案：${date} | 分离 | 竞争组先动 | 同组回落 | ${symbol} -2% 4% | 600000.SH 0% 2%`;
const check = `核对预案：${date}`;
beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const db = handle.db;
  await db
    .insert(schema.users)
    .values(["one", "other"].map((id) => ({ id, name: id, email: `${id}@example.test` })));
  await db.insert(schema.agentSessions).values(
    ["test", "branch", "second"].map((id) => ({
      id,
      userId: "one",
      model: "mock",
      provider: "mock",
    })),
  );
  await db.insert(schema.instruments).values({
    id: symbol,
    symbol,
    name: symbol,
    exchange: "CN",
    market: "cn",
    currency: "CNY",
    assetClass: "equity",
  });
  await db.insert(schema.candles).values(
    [prior, date].map((day) => {
      const ts = new Date(`${day}T15:00:00+08:00`);
      return {
        ts,
        ingestedAt: ts,
        open: 10.4,
        high: 11,
        low: 9,
        volume: 10,
        close: day === prior ? 10 : 9.5,
        interval: "1d" as const,
        instrumentId: symbol,
      };
    }),
  );
});
afterAll(async () => handle.close());
afterEach(() => {
  vi.restoreAllMocks();
  configureOverviewDatasourceClient(null);
});

async function call(text: string, sessionId = "test", userId = "one") {
  const tool = shortPlanTool(handle.db, {
    prompt: () => text,
    userId,
    compact: vi.fn(),
    save: vi.fn(),
    review: vi.fn(),
  });
  expect(tool.parameters.safeParse({ plan: {} }).success).toBe(false);
  const result = await tool.execute({}, { sessionId, toolCallId: "call", onUpdate: () => {} });
  const report = (result.details as { report?: unknown }).report;
  if (report) expect(reportSchema.safeParse(report).success).toBe(true);
  return JSON.parse(result.content);
}

it("locks an explicit original and first observations separately, retains unknowns and evaluates only within the original session", async () => {
  setTime(prior, "21:00");
  const both = await Promise.allSettled([call(freeze), call(freeze)]);
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await expect(call(freeze.replace("分离", "新模型"))).rejects.toThrow("拒绝覆盖");
  expect(await call(check)).toMatchObject({
    status: "not_ready",
    plan: { recordedAt: "2026-12-11T13:00:00.000Z", pattern: "分离" },
  });
  expect(await call(check, "branch")).toMatchObject({ status: "no_prior_plan" });
  await expect(call(check, "test", "other")).rejects.toThrow("不可用");
  const run = vi
    .fn()
    .mockResolvedValueOnce({ data: { quotes: [] } })
    .mockResolvedValueOnce({
      data: {
        quotes: [
          {
            symbol,
            price: 10.4,
            open: 10.4,
            high: 10.4,
            low: 10.4,
            prevClose: 10,
            amount: 104,
            volume: 10,
            time: `${date}T09:25:00+08:00`,
          },
        ],
      },
    });
  configureOverviewDatasourceClient({ run });
  setTime(date, "09:26");
  expect((await call(check)).status).toBe("awaiting_data");
  const a = await call(check);
  expect(a.summary).toMatchObject({
    planned: 2,
    observed: 1,
    within: 1,
    closeCount: 0,
    medianClose: null,
  });
  expect(await call(check)).toEqual(a);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0]?.[0]).toBe("quote.batch.cn");
  setTime(date, "16:00");
  const final = await call(check);
  expect(final.summary).toMatchObject({ observed: 1, within: 1, stage: "close", closeCount: 1 });
  expect(final.summary.medianClose).toBeCloseTo(-0.05);
  expect(final.snapshots).toHaveLength(2);
  expect(await call("预案账本：分离")).toMatchObject({ total: 1, negative: 1, positive: 0 });
  expect((await call("预案账本：其它")).total).toBe(0);
  await handle.db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, "test"));
  expect(await handle.db.select().from(schema.shortPlanEvents)).toHaveLength(0);
});

it("refuses indirect, ambiguous, late and future-dated freezes", async () => {
  setTime(prior, "14:59");
  await expect(call(freeze, "second")).rejects.toThrow();
  setTime(prior, "15:00");
  for (const prompt of [
    `请分析 ${freeze}`,
    freeze.replace("-2%", "5%"),
    freeze.replace("600000.SH", symbol),
    freeze.replace("分离", ""),
    freeze.replace(date, "2026-12-13"),
  ])
    await expect(call(prompt, "second")).rejects.toThrow();
  setTime(date, "09:15");
  await expect(call(freeze, "second")).rejects.toThrow("09:15");
  expect((await call("plan ledger", "second")).total).toBe(0);
});
