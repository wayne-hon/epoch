import { type CompletionRequest, MOCK_MODEL, type StreamFn, type ToolContext } from "@epoch/agent";
import { collaborationSnapshot, defaultRoster } from "@epoch/agent/capabilities";
import { expect, it, vi } from "vitest";
import { BUILTIN_PRESETS } from "../presets";
import { type Collaboration, collaborationTool } from "./collaboration";

function fixture(streamFn: StreamFn) {
  const context: Collaboration = {
    leader: "Lead",
    roster: defaultRoster,
    request: () => ({ id: "one", content: "团队协作：分析量能" }),
    presets: async () => BUILTIN_PRESETS.map((p) => ({ ...p, model: p.id })),
    tools: [],
    model: () => MOCK_MODEL,
    streamFn,
    charge: vi.fn(async () => {}),
  };
  const updates: string[] = [];
  const call: ToolContext = {
    sessionId: "lead",
    toolCallId: "call",
    onUpdate: (r) => updates.push(collaborationSnapshot.parse(r.details).phase),
  };
  const tasks = { task1: "分析量能", task2: "核对价格" };
  return { context, call, tasks, updates };
}
it("routes independent assignments before exchanging only public reports", async () => {
  const requests: CompletionRequest[] = [];
  const { context, call, tasks, updates } = fixture(async function* (req) {
    requests.push(req);
    yield { type: "text_delta", delta: `report-${req.model.id}` };
    yield { type: "done", stopReason: "stop", usage: { totalTokens: 10 } };
  });
  const tool = collaborationTool(context);
  expect(tool.parameters.safeParse({ task1: "missing" }).success).toBe(false);
  expect(tool.parameters.safeParse({ task1: "same", task2: "same" }).success).toBe(false);
  const result = await tool.execute(tasks, call);
  const state = collaborationSnapshot.parse(result.details);
  expect(state.phase).toBe("handoff");
  expect(updates).toContain("exchange");
  expect(state.members.map((m) => m.model)).toEqual(["dragon", "minimal"]);
  expect(context.charge).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(requests[0]?.messages.at(-1))).not.toContain(tasks.task2);
  expect(requests[2]?.messages.at(-1)?.content).toContain("report-minimal");
  expect(requests[3]?.messages.at(-1)?.content).toContain("report-dragon");
  expect((await tool.execute(tasks, call)).isError).toBe(true);
  expect(requests).toHaveLength(4);
});
it("keeps successful work when a colleague fails without exposing provider errors", async () => {
  const { context, call, tasks } = fixture(async function* (r) {
    if (r.model.id === "minimal") throw new Error("internal detail");
    yield { type: "text_delta", delta: "result" };
    yield { type: "done", stopReason: "stop" };
  });
  const result = await collaborationTool(context).execute(tasks, call);
  expect(collaborationSnapshot.parse(result.details).members.map((m) => m.status)).toEqual([
    "done",
    "failed",
  ]);
  expect(result.content).not.toContain("internal detail");
});
it("rejects implicit requests and missing member modes before dispatch", async () => {
  const { context, call, tasks } = fixture(vi.fn());
  const tool = collaborationTool(context);
  expect(
    (
      await collaborationTool({
        ...context,
        request: () => ({ id: "x", content: "普通提问" }),
      }).execute(tasks, call)
    ).isError,
  ).toBe(true);
  context.presets = async () => [];
  await expect(tool.execute(tasks, call)).rejects.toThrow("不可用");
  expect(context.streamFn).not.toHaveBeenCalled();
});
it("cancels all active workers without proceeding to peer review", async () => {
  const stop = new AbortController();
  let started = 0;
  const { context, call, tasks, updates } = fixture(async function* (request) {
    if (++started === 2) stop.abort();
    if (!request.signal?.aborted)
      await new Promise((resolve) =>
        request.signal?.addEventListener("abort", resolve, { once: true }),
      );
    yield { type: "done", stopReason: "aborted" };
  });
  await expect(
    collaborationTool(context).execute(tasks, { ...call, signal: stop.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(started).toBe(2);
  expect(updates).not.toContain("exchange");
});
it("does not run a peer round when disabled", async () => {
  const { context, call, tasks, updates } = fixture(async function* () {
    yield { type: "text_delta", delta: "report" };
    yield { type: "done", stopReason: "stop" };
  });
  context.roster = { ...defaultRoster, peerReview: false };
  await collaborationTool(context).execute(tasks, call);
  expect(context.charge).toHaveBeenCalledTimes(2);
  expect(updates).not.toContain("exchange");
});
