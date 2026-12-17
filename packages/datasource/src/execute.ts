import { biyingResponse } from "./biying";
import { ordinaryTimeout, requestTimeout } from "./biying-schedule";
import type { EndpointDefinition, EndpointParams, EndpointRequest } from "./definition";
import { DatasourceError, type DatasourceErrorCode, formatIssues, issuePaths } from "./errors";
import { recordAttempt } from "./feed-attempt";
import { type HostGovernor, type HostRequestResult, hostOf } from "./host-policy";
import type { FetchLike, FetchResponseLike } from "./transport";

/** Default abort deadline for one endpoint request. */
export const DEFAULT_TIMEOUT_MS = ordinaryTimeout;

export interface ExecuteOptions {
  trigger?: "read" | "probe" | "subscription" | "fallback";
  /** Injected transport; defaults to the runtime `fetch` when present. */
  fetchImpl?: FetchLike;
  /** Injectable clock (ms since epoch); defaults to `Date.now`. */
  now?: () => number;
  /** Abort deadline in milliseconds; defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Caller cancellation; aborts the request and surfaces `aborted`. */
  signal?: AbortSignal;
  /**
   * Shared host-level politeness governor. When provided, every request takes a
   * lease from it first (waiting for the host's turn, spending its daily budget,
   * refused while its breaker is open) and reports its outcome back afterwards.
   *
   * Absent by default so that a single call stays a pure transport call; the
   * `DatasourceClient` creates and owns one per client instance.
   */
  governor?: HostGovernor;
}

export interface EndpointExecution {
  /** Normalised payload, already validated by `definition.response`. */
  data: unknown;
  httpStatus: number;
  /** Wall time of the upstream round trip, measured with the injected clock. */
  latencyMs: number;
  /**
   * Id that produced `data`; only set by the fallback chain
   * (`executeEndpointWithFallbacks`). Absent means the requested endpoint.
   */
  usedId?: string;
  /**
   * Failed attempts made before the payload was obtained (empty when the first
   * endpoint succeeded). Populated by the fallback chain only.
   */
  attempts?: ExecutionAttempt[];
}

/** One failed attempt inside a fallback chain. */
export interface ExecutionAttempt {
  /** Endpoint id that was attempted. */
  id: string;
  errorCode: DatasourceErrorCode;
  latencyMs: number;
}

/**
 * Failures that justify trying an alternative source.
 *
 * `invalid_params` / `invalid_request` / `aborted` are deliberately absent: a
 * caller error or a cancellation must not spend a second upstream request, and
 * `no_transport` is an environment error that a fallback cannot fix.
 *
 * The politeness codes are degradable on purpose: a rate-limited, IP-blocked or
 * circuit-broken host is exactly the case a spare source exists for.
 */
export const DEGRADABLE_ERROR_CODES = [
  "blocked_endpoint",
  "network_error",
  "timeout",
  "http_error",
  "rate_limited",
  "upstream_blocked",
  "host_blocked",
  "decode_error",
  "schema_error",
] as const;

const DEGRADABLE = new Set<DatasourceErrorCode>(DEGRADABLE_ERROR_CODES);

/** True when a failed endpoint may be replaced by its declared fallback. */
export function isDegradableErrorCode(code: DatasourceErrorCode): boolean {
  return DEGRADABLE.has(code);
}

/** Upper bound on endpoints tried by one chain; a deeper graph is a typo. */
export const DEFAULT_MAX_CHAIN_LENGTH = 8;

/**
 * Error thrown when a chain could not produce a payload.
 *
 * It preserves the primary endpoint's classification (code, message, HTTP
 * status, issues) — callers see exactly what the main source did — and adds the
 * per-attempt trail. `DatasourceError` itself stays code-only.
 */
export class EndpointChainError extends DatasourceError {
  /** Every failed attempt, in execution order (primary first). */
  readonly attempts: readonly ExecutionAttempt[];

  constructor(primary: DatasourceError, attempts: readonly ExecutionAttempt[]) {
    super(primary.code, primary.message, {
      cause: primary.cause,
      httpStatus: primary.httpStatus,
      issues: primary.issues,
    });
    this.name = "EndpointChainError";
    this.attempts = attempts;
  }
}

export interface ChainExecuteOptions extends ExecuteOptions {
  /** Registry lookup used to resolve fallback ids; required when one is declared. */
  resolve?: (id: string) => EndpointDefinition | undefined;
  /** Endpoint count cap for one chain; defaults to `DEFAULT_MAX_CHAIN_LENGTH`. */
  maxChainLength?: number;
}

/**
 * Execute `definition`, then its declared fallbacks in order, until one
 * succeeds or the chain is exhausted.
 *
 * The plan is resolved up front (`buildFallbackPlan`), so a cycle or a missing
 * fallback id fails as `invalid_definition` *before* any request is made. A
 * `blocked` primary is recorded as a `blocked_endpoint` failure rather than
 * called — "blocked" means withdrawn — while a blocked *fallback* is still
 * attempted: it is the spare tyre by definition.
 */
export async function executeEndpointWithFallbacks(
  definition: EndpointDefinition,
  params: EndpointParams,
  options: ChainExecuteOptions = {},
): Promise<EndpointExecution> {
  const plan = buildFallbackPlan(
    definition,
    options.resolve,
    options.maxChainLength ?? DEFAULT_MAX_CHAIN_LENGTH,
  );
  const now = options.now ?? Date.now;
  const attempts: ExecutionAttempt[] = [];
  let primaryError: DatasourceError | undefined;

  for (const candidate of plan) {
    if (candidate.id === definition.id && candidate.tier === "blocked") {
      primaryError = blockedEndpointError(candidate);
      attempts.push({ id: candidate.id, errorCode: primaryError.code, latencyMs: 0 });
      continue;
    }

    const startedAt = now();
    try {
      const execution = await executeEndpoint(
        candidate,
        params,
        candidate === definition ? options : { ...options, trigger: "fallback" },
      );
      return { ...execution, usedId: candidate.id, attempts };
    } catch (error) {
      const failure = toDatasourceError(error, candidate.id);
      attempts.push({
        id: candidate.id,
        errorCode: failure.code,
        latencyMs: Math.max(0, now() - startedAt),
      });
      primaryError ??= failure;
      if (!isDegradableErrorCode(failure.code)) {
        // A params/definition/cancellation error will not improve on the next
        // source, so stop immediately and surface *that* failure.
        throw new EndpointChainError(failure, attempts);
      }
    }
  }

  throw new EndpointChainError(primaryError ?? blockedEndpointError(definition), attempts);
}

/**
 * Flatten the fallback graph into execution order: the primary first, then each
 * fallback depth-first in declaration order, de-duplicated.
 *
 * Throws `invalid_definition` for a cycle (the error names the whole loop), for
 * an id that is not registered, and for a graph longer than `maxChainLength`.
 * Resolution validates nothing else: `blocked` fallbacks are legal.
 */
export function buildFallbackPlan(
  primary: EndpointDefinition,
  resolve?: (id: string) => EndpointDefinition | undefined,
  maxChainLength: number = DEFAULT_MAX_CHAIN_LENGTH,
): EndpointDefinition[] {
  const plan: EndpointDefinition[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();

  const walk = (definition: EndpointDefinition, path: readonly string[]): void => {
    if (visiting.has(definition.id)) {
      throw new DatasourceError(
        "invalid_definition",
        `Fallback cycle detected for endpoint "${primary.id}": ${[...path, definition.id].join(" -> ")}.`,
      );
    }
    if (done.has(definition.id)) return;
    visiting.add(definition.id);
    done.add(definition.id);
    plan.push(definition);
    if (plan.length > maxChainLength) {
      throw new DatasourceError(
        "invalid_definition",
        `Fallback chain for endpoint "${primary.id}" exceeds ${maxChainLength} endpoints; declare fewer alternatives.`,
      );
    }
    for (const fallbackId of definition.fallbacks ?? []) {
      const target = resolve?.(fallbackId);
      if (!target) {
        throw new DatasourceError(
          "invalid_definition",
          `Endpoint "${definition.id}" declares fallback "${fallbackId}", which is not registered.`,
        );
      }
      walk(target, [...path, definition.id]);
    }
    visiting.delete(definition.id);
  };

  walk(primary, []);
  return plan;
}

/** Same classification/message as `EndpointRegistry.assertRunnable` uses. */
function blockedEndpointError(definition: EndpointDefinition): DatasourceError {
  return new DatasourceError(
    "blocked_endpoint",
    `Endpoint "${definition.id}" is blocked${
      definition.notes ? `: ${definition.notes}` : "; it was withdrawn from the runnable catalog."
    }`,
  );
}

function toDatasourceError(error: unknown, id: string): DatasourceError {
  if (error instanceof DatasourceError) return error;
  return new DatasourceError("network_error", `Endpoint "${id}" failed: ${describeError(error)}`, {
    cause: error,
  });
}

/**
 * One execution of a registered endpoint: params → request → transport →
 * decode → normalise → schema validation.
 *
 * Every failure is a classified `DatasourceError`, so the API layer, the probe
 * and (later) agent tools share one error vocabulary. Nothing here caches or
 * checks tiers — those live in the registry/cache/client layers.
 */
export async function executeEndpoint(
  definition: EndpointDefinition,
  params: EndpointParams,
  options: ExecuteOptions = {},
): Promise<EndpointExecution> {
  const started = Date.now();
  try {
    const result = await performEndpoint(definition, params, options);
    recordAttempt(definition, params, started, options.trigger ?? "read", result);
    return result;
  } catch (error) {
    recordAttempt(definition, params, started, options.trigger ?? "read", undefined, error);
    throw error;
  }
}
async function performEndpoint(
  definition: EndpointDefinition,
  params: EndpointParams,
  options: ExecuteOptions,
): Promise<EndpointExecution> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? requestTimeout(definition.id);
  const startedAt = now();

  const validatedParams = definition.params.safeParse(params);
  if (!validatedParams.success) {
    throw new DatasourceError(
      "invalid_params",
      `Invalid params for endpoint "${definition.id}": ${formatIssues(validatedParams.error)}`,
      { issues: issuePaths(validatedParams.error) },
    );
  }

  let request: EndpointRequest;
  try {
    request = definition.buildRequest(validatedParams.data as EndpointParams);
  } catch (error) {
    throw new DatasourceError(
      "invalid_request",
      `Endpoint "${definition.id}" could not build a request: ${describeError(error)}`,
      { cause: error },
    );
  }
  if (typeof request?.url !== "string" || request.url.length === 0) {
    throw new DatasourceError(
      "invalid_request",
      `Endpoint "${definition.id}" built an empty request URL.`,
    );
  }

  const fetchImpl = options.fetchImpl ?? resolveGlobalFetch();
  const governor = options.governor;
  const host = governor === undefined ? undefined : hostOf(request.url);
  const record = (result: HostRequestResult): void => {
    if (governor !== undefined && host !== undefined) governor.record(host, result);
  };
  // Acquire *before* the deadline starts: queueing for the host's turn is
  // politeness, not an upstream timeout. A refusal (breaker open, daily budget
  // spent, half-open probe already in flight) is a classified `DatasourceError`
  // and no request is sent. `acquireNow` keeps the unthrottled case synchronous,
  // so enabling the governor does not add a microtask to every call.
  if (options.signal?.aborted)
    throw new DatasourceError("aborted", `Endpoint "${definition.id}" cancelled.`);
  const lease =
    governor !== undefined && host !== undefined
      ? (governor.acquireNow(host) ?? (await governor.acquire(host)))
      : undefined;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const outer = options.signal;
  const relayAbort = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", relayAbort);
  }

  const id = definition.id;
  const paid = definition.authRequired;
  let status: number | undefined;
  try {
    if (outer?.aborted) throw new DatasourceError("aborted", `Endpoint "${id}" cancelled.`);
    const response = await fetchImpl(request.url, {
      method: request.method ?? "GET",
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
      ...(definition.provider === "biying" && { redirect: "error" as const }),
    });
    status = response.status;
    const input =
      definition.provider === "biying"
        ? await biyingResponse(response, id, Number((validatedParams.data as EndpointParams).limit))
        : response;
    if (!input.ok) throw httpStatusError(id, status);
    const raw = await (definition.read ?? readJson)(input, validatedParams.data as EndpointParams);
    if (controller.signal.aborted) throw new Error("cancelled");
    const mapped = definition.parse ? definition.parse(raw) : raw;
    const result = definition.response.safeParse(mapped);
    if (!result.success)
      throw new DatasourceError(
        "schema_error",
        `Endpoint "${id}" response did not match its schema${paid ? "" : `: ${formatIssues(result.error)}`}.`,
        { httpStatus: status, issues: issuePaths(result.error) },
      );
    record({ ok: true, httpStatus: status });
    return { data: result.data, httpStatus: status, latencyMs: Math.max(0, now() - startedAt) };
  } catch (error) {
    const code = timedOut
      ? "timeout"
      : outer?.aborted
        ? "aborted"
        : status === undefined
          ? "network_error"
          : "decode_error";
    const failure =
      error instanceof DatasourceError && !controller.signal.aborted
        ? error
        : new DatasourceError(
            code,
            `Endpoint "${id}" ${timedOut ? `timed out after ${timeoutMs}ms` : code}${paid ? "" : `: ${describeError(error)}`}.`,
            { httpStatus: status, ...(!paid && { cause: error }) },
          );
    record({ ok: false, httpStatus: status, errorCode: failure.code });
    throw failure;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", relayAbort);
    lease?.release();
  }
}

async function readJson(response: FetchResponseLike): Promise<unknown> {
  return response.json();
}

/**
 * Classify a non-2xx response.
 *
 * 429 is the host explicitly asking this client to slow down; 403 and 501 are
 * what a vendor's anti-crawler layer returns when it refuses the *client*
 * (Eastmoney's WAF resets TLS, Tencent answers 501) rather than failing one
 * endpoint. Those two are degradable: another host may serve the same data.
 * Everything else stays the generic `http_error`.
 */
function httpStatusError(endpointId: string, status: number): DatasourceError {
  if (status === 429) {
    return new DatasourceError(
      "rate_limited",
      `Endpoint "${endpointId}" was rate limited by the upstream (HTTP 429); back off before retrying.`,
      { httpStatus: status },
    );
  }
  if (status === 403 || status === 501) {
    return new DatasourceError(
      "upstream_blocked",
      `Endpoint "${endpointId}" was refused by the upstream (HTTP ${status}); the host is blocking this client rather than failing the endpoint.`,
      { httpStatus: status },
    );
  }
  return new DatasourceError("http_error", `Endpoint "${endpointId}" returned HTTP ${status}.`, {
    httpStatus: status,
  });
}

/**
 * Resolve the runtime `fetch` exactly once per call.
 *
 * Kept behind a runtime check so this package can be imported in environments
 * without a fetch global (older Node, tests of the no-transport error path).
 */
function resolveGlobalFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate === "function") return candidate as FetchLike;
  throw new DatasourceError(
    "no_transport",
    "No fetch transport available: pass `fetchImpl` to the datasource client/probe.",
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
