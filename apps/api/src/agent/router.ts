/**
 * Task-based model routing: "fast model for data extraction, deep model for
 * reasoning".
 *
 * The mapping is intentionally tiny and env-driven. A session keeps the model
 * it was created with; the router answers a different question — which model
 * should a *role call* use — so it can be adopted by the research team (or a
 * summarizer) one role at a time without touching the session transcript.
 *
 * Task catalog:
 * - `summarize` / `extract` / `classify` — mechanical, high-volume work. Route
 *   to `AGENT_FAST_MODEL` when configured.
 * - `reason` / `critique` — the judgement-heavy roles. Route to
 *   `AGENT_DEEP_MODEL` when configured.
 *
 * Any other task (typos, future roles) falls back to `AGENT_MODEL`: an unknown
 * task must never silently pick a model tier.
 */

/** Tasks the router understands. */
export const AGENT_TASKS = ["summarize", "extract", "classify", "reason", "critique"] as const;

export type AgentTask = (typeof AGENT_TASKS)[number];

/** Which tier a task belongs to; `"default"` means "no tier, use AGENT_MODEL". */
export type ModelTier = "fast" | "deep" | "default";

const FAST_TASKS: ReadonlySet<string> = new Set(["summarize", "extract", "classify"]);
const DEEP_TASKS: ReadonlySet<string> = new Set(["reason", "critique"]);

/** Default task→tier table. Exported so docs and UI can render it from one source. */
export const DEFAULT_MODEL_ROUTES: Readonly<Record<AgentTask, Exclude<ModelTier, "default">>> = {
  summarize: "fast",
  extract: "fast",
  classify: "fast",
  reason: "deep",
  critique: "deep",
};

/** The env slice the router reads. Mirrors the `AGENT_*` variables in `env.ts`. */
export interface ModelRoutingEnv {
  /** Default model; also the fallback when a tier is not configured. */
  AGENT_MODEL: string;
  /** Optional fast-tier model. Empty/whitespace is treated as unset. */
  AGENT_FAST_MODEL?: string;
  /** Optional deep-tier model. Empty/whitespace is treated as unset. */
  AGENT_DEEP_MODEL?: string;
}

export interface ModelRoute {
  /** Model id to use for this task. */
  model: string;
  /**
   * `"env"` when the tier model was explicitly configured, `"default"` when the
   * task has no tier or the tier is unset and `AGENT_MODEL` is used.
   */
  reason: "env" | "default";
}

/** Resolves which tier a task belongs to (unknown tasks → `"default"`). */
export function taskTier(task: string): ModelTier {
  if (FAST_TASKS.has(task)) return "fast";
  if (DEEP_TASKS.has(task)) return "deep";
  return "default";
}

/** The `AGENT_MODEL_ROUTING` switch. `off` (the default) keeps every call on `AGENT_MODEL`. */
export const MODEL_ROUTING_MODES = ["off", "on"] as const;

export type ModelRoutingMode = (typeof MODEL_ROUTING_MODES)[number];

/**
 * Routing configuration in the shape the team runner and the provider consume.
 *
 * `enabled` is the rollout switch and `env` carries the model ids the router
 * resolves; keeping both in one object makes it impossible to turn routing on
 * and silently lose the tier models.
 */
export interface ModelRoutingConfig {
  enabled: boolean;
  env: ModelRoutingEnv;
}

/**
 * Reads `AGENT_MODEL_ROUTING`: `on` / `1` / `true` (case-insensitive) enables
 * routing; anything else — including unset — keeps today's single-model path.
 */
export function isModelRoutingEnabled(raw: string | null | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "on" || value === "1" || value === "true";
}

/** Reads the routing switch and the three model ids from an environment slice. */
export function modelRoutingFromEnv(
  source: NodeJS.ProcessEnv = process.env,
  fallbackModel?: string,
): ModelRoutingConfig {
  return {
    enabled: isModelRoutingEnabled(source.AGENT_MODEL_ROUTING),
    env: {
      AGENT_MODEL:
        configuredModel(source.AGENT_MODEL) ?? configuredModel(fallbackModel) ?? "gpt-4.1-mini",
      AGENT_FAST_MODEL: configuredModel(source.AGENT_FAST_MODEL),
      AGENT_DEEP_MODEL: configuredModel(source.AGENT_DEEP_MODEL),
    },
  };
}

/**
 * Resolves a task's model honouring the rollout switch.
 *
 * With routing off this is always `AGENT_MODEL`: the caller's behaviour is
 * unchanged until an operator flips `AGENT_MODEL_ROUTING=on`. With routing on
 * it is exactly `resolveModel`, so the task catalog stays the single source of
 * truth for which tier a task belongs to.
 */
export function resolveRoutedModel(input: {
  task: AgentTask | string;
  env: ModelRoutingEnv;
  enabled: boolean;
}): ModelRoute {
  if (!input.enabled) return { model: input.env.AGENT_MODEL, reason: "default" };
  return resolveModel({ task: input.task, env: input.env });
}

/**
 * Resolves the model id for a task.
 *
 * Pure and side-effect free, so callers can resolve once per role call and
 * tests do not need a provider or network.
 */
export function resolveModel(input: {
  task: AgentTask | string;
  env: ModelRoutingEnv;
}): ModelRoute {
  const defaultModel = input.env.AGENT_MODEL;
  const tier = taskTier(input.task);

  if (tier === "fast") {
    const fast = configuredModel(input.env.AGENT_FAST_MODEL);
    if (fast) return { model: fast, reason: "env" };
  }
  if (tier === "deep") {
    const deep = configuredModel(input.env.AGENT_DEEP_MODEL);
    if (deep) return { model: deep, reason: "env" };
  }

  // No tier (unknown task) or an unconfigured tier: the default model wins.
  return { model: defaultModel, reason: "default" };
}

function configuredModel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
