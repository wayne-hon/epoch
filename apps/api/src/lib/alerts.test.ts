import { describe, expect, it, vi } from "vitest";
import { createAlerter } from "./alerts";

function eventsCollector() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("alerter", () => {
  it("is disabled without a webhook and falls back to the log", () => {
    const log = vi.fn();
    const alerter = createAlerter({ log });
    expect(alerter.enabled).toBe(false);
    const attempted = alerter.send({
      event: "datasource.probe_failed",
      severity: "critical",
      message: "unavailable",
    });
    expect(attempted).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("posts a JSON payload when configured", async () => {
    const { calls, fetchImpl } = eventsCollector();
    const alerter = createAlerter({ webhookUrl: "https://hooks.example.test/x", fetchImpl });
    const attempted = alerter.send({
      event: "datasource.probe_failed",
      severity: "warning",
      message: "3 endpoints failed",
      context: { failed: 3 },
    });
    expect(attempted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.event).toBe("datasource.probe_failed");
    expect(body.severity).toBe("warning");
    expect(body.context).toEqual({ failed: 3 });
  });

  it("suppresses identical events inside the dedupe window", async () => {
    const { calls, fetchImpl } = eventsCollector();
    let clock = 0;
    const alerter = createAlerter({
      webhookUrl: "https://hooks.example.test/x",
      fetchImpl,
      now: () => clock,
      dedupeWindowMs: 60_000,
    });
    expect(alerter.send({ event: "a", severity: "info", message: "m" })).toBe(true);
    clock = 30_000;
    expect(alerter.send({ event: "a", severity: "info", message: "m" })).toBe(false);
    clock = 61_000;
    expect(alerter.send({ event: "a", severity: "info", message: "m" })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(2);
  });

  it("swallows delivery failures", async () => {
    const log = vi.fn();
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const alerter = createAlerter({
      webhookUrl: "https://hooks.example.test/x",
      fetchImpl,
      log,
    });
    expect(alerter.send({ event: "b", severity: "critical", message: "boom" })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toHaveBeenCalledWith(
      "[alert] delivery failed",
      expect.objectContaining({ event: "b" }),
    );
  });
});
