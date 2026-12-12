import { describe, expect, it } from "vitest";
import {
  AGENT_TASKS,
  DEFAULT_MODEL_ROUTES,
  isModelRoutingEnabled,
  type ModelRoutingEnv,
  modelRoutingFromEnv,
  resolveModel,
  resolveRoutedModel,
  taskTier,
} from "./router";

const baseEnv: ModelRoutingEnv = {
  AGENT_MODEL: "default-model",
  AGENT_FAST_MODEL: "fast-model",
  AGENT_DEEP_MODEL: "deep-model",
};

describe("resolveModel", () => {
  it("routes mechanical tasks to the fast tier when configured", () => {
    for (const task of ["summarize", "extract", "classify"] as const) {
      expect(resolveModel({ task, env: baseEnv })).toEqual({
        model: "fast-model",
        reason: "env",
      });
    }
  });

  it("routes reasoning tasks to the deep tier when configured", () => {
    for (const task of ["reason", "critique"] as const) {
      expect(resolveModel({ task, env: baseEnv })).toEqual({
        model: "deep-model",
        reason: "env",
      });
    }
  });

  it("falls back to the default model when a tier is not configured", () => {
    const env: ModelRoutingEnv = { AGENT_MODEL: "default-model" };
    for (const task of AGENT_TASKS) {
      expect(resolveModel({ task, env })).toEqual({
        model: "default-model",
        reason: "default",
      });
    }
  });

  it("treats blank tier variables as unset", () => {
    const env: ModelRoutingEnv = {
      AGENT_MODEL: "default-model",
      AGENT_FAST_MODEL: "   ",
      AGENT_DEEP_MODEL: "",
    };
    expect(resolveModel({ task: "summarize", env })).toEqual({
      model: "default-model",
      reason: "default",
    });
    expect(resolveModel({ task: "critique", env })).toEqual({
      model: "default-model",
      reason: "default",
    });
  });

  it("never silently tiers an unknown task", () => {
    expect(resolveModel({ task: "translate", env: baseEnv })).toEqual({
      model: "default-model",
      reason: "default",
    });
    expect(resolveModel({ task: "", env: baseEnv })).toEqual({
      model: "default-model",
      reason: "default",
    });
  });
});

describe("taskTier", () => {
  it("maps the default task catalog to tiers", () => {
    expect(taskTier("summarize")).toBe("fast");
    expect(taskTier("extract")).toBe("fast");
    expect(taskTier("classify")).toBe("fast");
    expect(taskTier("reason")).toBe("deep");
    expect(taskTier("critique")).toBe("deep");
    expect(taskTier("unknown-task")).toBe("default");
  });

  it("keeps DEFAULT_MODEL_ROUTES aligned with taskTier", () => {
    for (const task of AGENT_TASKS) {
      expect(DEFAULT_MODEL_ROUTES[task]).toBe(taskTier(task));
    }
  });
});

describe("isModelRoutingEnabled", () => {
  it("treats on/1/true as enabled, case-insensitively", () => {
    for (const raw of ["on", "ON", "On", " 1 ", "true", "TRUE"]) {
      expect(isModelRoutingEnabled(raw)).toBe(true);
    }
  });

  it("treats unset, blank and anything else as off", () => {
    for (const raw of [undefined, null, "", "   ", "off", "0", "false", "enabled", "yes"]) {
      expect(isModelRoutingEnabled(raw)).toBe(false);
    }
  });
});

describe("modelRoutingFromEnv", () => {
  it("reads the switch and the three model ids, trimming surrounding blanks", () => {
    expect(
      modelRoutingFromEnv({
        AGENT_MODEL_ROUTING: "on",
        AGENT_MODEL: " base-model ",
        AGENT_FAST_MODEL: " fast-model ",
        AGENT_DEEP_MODEL: " deep-model ",
      }),
    ).toEqual({
      enabled: true,
      env: {
        AGENT_MODEL: "base-model",
        AGENT_FAST_MODEL: "fast-model",
        AGENT_DEEP_MODEL: "deep-model",
      },
    });
  });

  it("defaults to off and treats blank tier ids as unset", () => {
    const config = modelRoutingFromEnv(
      { AGENT_FAST_MODEL: "   ", AGENT_DEEP_MODEL: "" },
      "provider-model",
    );
    expect(config.enabled).toBe(false);
    expect(config.env.AGENT_MODEL).toBe("provider-model");
    expect(config.env.AGENT_FAST_MODEL ?? null).toBeNull();
    expect(config.env.AGENT_DEEP_MODEL ?? null).toBeNull();
  });
});

describe("resolveRoutedModel", () => {
  it("keeps every task on the default model while routing is off", () => {
    for (const task of AGENT_TASKS) {
      expect(resolveRoutedModel({ task, env: baseEnv, enabled: false })).toEqual({
        model: "default-model",
        reason: "default",
      });
    }
  });

  it("selects the fast/deep model for a task once routing is on", () => {
    expect(resolveRoutedModel({ task: "summarize", env: baseEnv, enabled: true })).toEqual({
      model: "fast-model",
      reason: "env",
    });
    expect(resolveRoutedModel({ task: "reason", env: baseEnv, enabled: true })).toEqual({
      model: "deep-model",
      reason: "env",
    });
    expect(resolveRoutedModel({ task: "critique", env: baseEnv, enabled: true })).toEqual({
      model: "deep-model",
      reason: "env",
    });
  });

  it("falls back to the default model when the tier model is not configured", () => {
    const env: ModelRoutingEnv = { AGENT_MODEL: "default-model" };
    expect(resolveRoutedModel({ task: "reason", env, enabled: true })).toEqual({
      model: "default-model",
      reason: "default",
    });
  });
});
