import type { CompletionRequest, Model, StreamEvent, StreamFn } from "@epoch/agent";
import { describe, expect, it } from "vitest";
import { summarizeModelFor } from "./provider";
import { type ModelRoutingConfig, taskTier } from "./router";
import { createAgentRoleRunner, ROLE_TASKS, type RoleCallAudit } from "./team/roles";
import { ROLE_NAMES, type RoleRunner } from "./team/types";

/**
 * Model routing at the role-call boundary.
 *
 * Everything here is offline: a fake `StreamFn` records the model the runner
 * actually passed to the agent, and the audit callback records what the runner
 * *says* it did. Both must agree, otherwise the audit trail lies about spend.
 */

const BASE_MODEL: Model = {
  provider: "test",
  id: "base-model",
  label: "Base Model",
  contextWindow: 32_000,
  maxTokens: 2_048,
};

const ROUTING_OFF: ModelRoutingConfig = {
  enabled: false,
  env: {
    AGENT_MODEL: BASE_MODEL.id,
    AGENT_FAST_MODEL: "fast-model",
    AGENT_DEEP_MODEL: "deep-model",
  },
};

const ROUTING_ON: ModelRoutingConfig = { ...ROUTING_OFF, enabled: true };

function recordingStreamFn(seen: Model[]): StreamFn {
  return async function* (request: CompletionRequest): AsyncGenerator<StreamEvent> {
    seen.push(request.model);
    yield { type: "text_delta", delta: "{}" };
    yield { type: "done", stopReason: "stop" };
  };
}

async function runEveryRole(runner: RoleRunner): Promise<void> {
  for (const role of ROLE_NAMES) {
    await runner(role, "prompt", { role, input: {} });
  }
}

/** The five research/evidence stages are judgement work (`reason`). */
const REASON_ROLES = ["proposer", "implementer", "critic", "replicator", "factChecker"] as const;

describe("ROLE_TASKS", () => {
  it("maps every role to a router task", () => {
    expect(Object.keys(ROLE_TASKS).sort()).toEqual([...ROLE_NAMES].sort());
    for (const role of REASON_ROLES) expect(ROLE_TASKS[role]).toBe("reason");
    expect(ROLE_TASKS.portfolioManager).toBe("critique");
  });

  it("keeps every role on the deep tier", () => {
    for (const role of ROLE_NAMES) expect(taskTier(ROLE_TASKS[role])).toBe("deep");
  });
});

describe("createAgentRoleRunner model routing", () => {
  it("keeps every role on the base model when routing is off", async () => {
    const seen: Model[] = [];
    const audits: RoleCallAudit[] = [];
    const runner = createAgentRoleRunner({
      model: BASE_MODEL,
      streamFn: recordingStreamFn(seen),
      routing: ROUTING_OFF,
      onRoleCall: (call) => audits.push(call),
    });

    await runEveryRole(runner);

    expect(seen.map((model) => model.id)).toEqual(ROLE_NAMES.map(() => "base-model"));
    expect(audits.map((audit) => audit.tier)).toEqual(ROLE_NAMES.map(() => "default"));
    expect(audits.map((audit) => audit.reason)).toEqual(ROLE_NAMES.map(() => "default"));
  });

  it("routes deep roles to AGENT_DEEP_MODEL and audits role, task, tier and model", async () => {
    const seen: Model[] = [];
    const audits: RoleCallAudit[] = [];
    const runner = createAgentRoleRunner({
      model: BASE_MODEL,
      streamFn: recordingStreamFn(seen),
      routing: ROUTING_ON,
      onRoleCall: (call) => audits.push(call),
    });

    await runEveryRole(runner);

    expect(seen.map((model) => model.id)).toEqual(ROLE_NAMES.map(() => "deep-model"));
    expect(audits).toEqual(
      ROLE_NAMES.map((role) => ({
        role,
        task: ROLE_TASKS[role],
        tier: "deep",
        model: "deep-model",
        reason: "env",
      })),
    );
    // A routed tier inherits the provider/window/limits of the base model.
    expect(seen[0]?.provider).toBe(BASE_MODEL.provider);
    expect(seen[0]?.contextWindow).toBe(BASE_MODEL.contextWindow);
  });

  it("falls back to the base model when the deep tier is not configured", async () => {
    const seen: Model[] = [];
    const audits: RoleCallAudit[] = [];
    const runner = createAgentRoleRunner({
      model: BASE_MODEL,
      streamFn: recordingStreamFn(seen),
      routing: { enabled: true, env: { AGENT_MODEL: BASE_MODEL.id } },
      onRoleCall: (call) => audits.push(call),
    });

    await runEveryRole(runner);

    expect(seen.map((model) => model.id)).toEqual(ROLE_NAMES.map(() => "base-model"));
    expect(audits.map((audit) => audit.reason)).toEqual(ROLE_NAMES.map(() => "default"));
    expect(audits.map((audit) => audit.tier)).toEqual(ROLE_NAMES.map(() => "default"));
  });

  it("keeps the pre-routing behaviour when no routing config is injected", async () => {
    const seen: Model[] = [];
    const audits: RoleCallAudit[] = [];
    const runner = createAgentRoleRunner({
      model: BASE_MODEL,
      streamFn: recordingStreamFn(seen),
      onRoleCall: (call) => audits.push(call),
    });

    await runEveryRole(runner);

    expect(seen.map((model) => model.id)).toEqual(ROLE_NAMES.map(() => "base-model"));
    expect(audits.map((audit) => audit.model)).toEqual(ROLE_NAMES.map(() => "base-model"));
  });
});

describe("summarizeModelFor", () => {
  it("returns the provider model while routing is off", () => {
    expect(summarizeModelFor(BASE_MODEL, ROUTING_OFF)).toBe(BASE_MODEL);
  });

  it("routes summary calls to the fast model when routing is on", () => {
    const summary = summarizeModelFor(BASE_MODEL, ROUTING_ON);
    expect(summary.id).toBe("fast-model");
    expect(summary.label).toBe("fast-model");
    expect(summary.provider).toBe(BASE_MODEL.provider);
    expect(summary.contextWindow).toBe(BASE_MODEL.contextWindow);
    expect(summary.maxTokens).toBe(BASE_MODEL.maxTokens);
  });

  it("keeps the provider model when the fast tier is not configured", () => {
    expect(
      summarizeModelFor(BASE_MODEL, { enabled: true, env: { AGENT_MODEL: BASE_MODEL.id } }),
    ).toBe(BASE_MODEL);
  });
});
