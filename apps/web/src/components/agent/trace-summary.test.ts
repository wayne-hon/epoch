import { expect, it } from "vitest";
import { scheduleRows, type TraceRow, traceSummary } from "./trace-summary";

it("weights minute buckets, excludes projections from outcomes and aligns Shanghai hours", () => {
  const row: TraceRow = {
    at: Date.parse("2026-12-17T01:00:00+08:00"),
    id: "x",
    runId: "x",
    duration: 1,
    trigger: "read",
    dataDate: null,
    kind: "feed",
    title: "sample",
    status: "ok",
    count: 12,
  };
  const r = traceSummary([
    row,
    { ...row, status: "failed", count: 2 },
    { ...row, status: "plan" },
    { ...row, status: "running" },
    { ...row, status: "empty", count: 1 },
  ]);
  expect(r).toMatchObject({ actual: 15, ok: 12, failed: 2, expected: 1 });
  expect(r.buckets[1]).toMatchObject({ count: 15, errors: 2, expected: 1 });
  expect(scheduleRows("2026-12-17", [], [])).toEqual([]);
});
