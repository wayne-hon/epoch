/**
 * Host-level politeness: per-host pacing, concurrency, daily budget and a
 * circuit breaker.
 *
 * Why this exists: the datasource layer talks to *public* upstreams that ban
 * source IPs after a burst (Eastmoney's push2 is the canonical example, Tencent
 * answered 501 during a sweep). "Many errors in a row" is a symptom; the
 * disease is a client that looks like a crawler. A {@link HostGovernor} makes
 * the polite cadence a precondition of the request instead of a postmortem:
 * every request must take a lease, which waits for the host's turn, spends the
 * host's daily budget, and is refused outright while the host's breaker is open.
 *
 * Design constraints:
 * - No I/O and no dependency: the clock, the sleep function and the jitter
 *   source are injected, so the whole thing is unit-testable without waiting.
 * - State is per governor instance. Share one instance across every caller that
 *   hits the same upstream (the client does this per instance) or the limits
 *   only apply within one call site.
 * - The governor never throws for an upstream failure: `record` classifies the
 *   outcome, `acquire` is the only method that rejects.
 */

import { DatasourceError, type DatasourceErrorCode } from "./errors";

/** How a host's circuit breaker treats consecutive blocking failures. */
export interface BreakerPolicy {
  /** Consecutive blocking failures that open the breaker. */
  failureThreshold: number;
  /** How long the breaker stays open before it lets one probe through. */
  cooldownMs: number;
}

/**
 * Politeness budget of one host.
 *
 * `minIntervalMs` is measured between request *starts* (not between response
 * and next request), which is the quantity a vendor's rate limiter sees.
 */
export interface HostPolicy {
  /** Minimum gap between two request starts on the same host. */
  minIntervalMs: number;
  /** In-flight request ceiling per host; callers above it queue, never fail. */
  maxConcurrent: number;
  /** Upper bound of the uniform random delay added to every interval. */
  jitterMs: number;
  /** Requests allowed per host per UTC day. */
  dailyBudget: number;
  breaker: BreakerPolicy;
}

/**
 * One row of the default table: a hostname suffix plus the numeric budget.
 *
 * `maxConcurrent`/`jitterMs`/`breaker` are optional so the table stays readable;
 * omitted fields inherit {@link DEFAULT_HOST_POLICY}.
 */
export interface HostPolicyRule {
  /** Hostname suffix (`szse.cn` also matches `www.szse.cn`). */
  host: string;
  minIntervalMs: number;
  dailyBudget: number;
  maxConcurrent?: number;
  jitterMs?: number;
  breaker?: Partial<BreakerPolicy>;
}

/** Per-host override; merged on top of the matched rule (and its defaults). */
export interface HostPolicyOverride {
  minIntervalMs?: number;
  maxConcurrent?: number;
  jitterMs?: number;
  dailyBudget?: number;
  breaker?: Partial<BreakerPolicy>;
}

/**
 * Defaults every rule starts from: one request at a time, at most one per
 * second, an unpredictable sub-300ms jitter, 1000 requests/day, and a breaker
 * that opens after 3 consecutive blocks for 15 minutes.
 */
export const DEFAULT_BREAKER_POLICY: BreakerPolicy = {
  failureThreshold: 3,
  cooldownMs: 15 * 60_000,
};

/** Baseline policy used when a host matches no rule (or a rule omits a field). */
export const DEFAULT_HOST_POLICY: HostPolicy = {
  minIntervalMs: 1_000,
  maxConcurrent: 1,
  jitterMs: 300,
  dailyBudget: 1_000,
  breaker: DEFAULT_BREAKER_POLICY,
};

/**
 * Default per-host table.
 *
 * Numbers are deliberately conservative and ordered by how badly the vendor
 * reacts to bursts:
 * - `push2`/`push2his` ban the source IP for minutes after a short burst → 3s.
 * - exchange/official endpoints (szse, sse) tolerate 600ms.
 * - cninfo/csindex/tencent/sina are ordinary public endpoints → 1–2s.
 * - unknown hosts fall back to 1s, the most conservative "ordinary" cadence.
 *
 * The same numbers are published in `docs/operations/host-politeness.md`; keep the
 * table, the docs and `docs/operations/crawl-policy.md` in sync when a host is added.
 */
export const DEFAULT_HOST_POLICY_RULES: readonly HostPolicyRule[] = [
  { host: "push2.eastmoney.com", minIntervalMs: 3_000, dailyBudget: 500 },
  { host: "push2his.eastmoney.com", minIntervalMs: 3_000, dailyBudget: 500 },
  { host: "datacenter-web.eastmoney.com", minIntervalMs: 800, dailyBudget: 2_000 },
  { host: "szse.cn", minIntervalMs: 600, dailyBudget: 2_000 },
  { host: "sse.com.cn", minIntervalMs: 600, dailyBudget: 2_000 },
  { host: "gtimg.cn", minIntervalMs: 1_500, dailyBudget: 2_000 },
  // Fuyao (同花顺) OpenAPI: paid-tier rate limits are generous but the vendor
  // asks for serial use; 400ms keeps a capability chain well under its quota.
  { host: "fuyao.aicubes.cn", minIntervalMs: 400, dailyBudget: 2_000 },
  // Biying (必盈数据): the licence is a path segment and the base plan allows
  // 300 req/min; serial use plus 500ms keeps every capability chain far below
  // that. 5000/day is the conservative budget for a credentialed source that
  // also feeds ingestion.
  { host: "api.biyingapi.com", minIntervalMs: 500, dailyBudget: 5_000 },
  // Bulk requests have a separate three-per-minute allowance.
  { host: "vip.biyingapi.com", minIntervalMs: 21_000, dailyBudget: 5_000 },
  { host: "sina.com.cn", minIntervalMs: 1_000, dailyBudget: 2_000 },
  { host: "sinajs.cn", minIntervalMs: 1_000, dailyBudget: 2_000 },
  { host: "cninfo.com.cn", minIntervalMs: 1_000, dailyBudget: 1_000 },
  { host: "csindex.com.cn", minIntervalMs: 2_000, dailyBudget: 300 },
];

/** Host key used for a URL that cannot be parsed (treated as an unknown host). */
export const UNKNOWN_HOST = "(unknown-host)";

/**
 * Normalise a hostname for table lookup and state keying: trim, lower-case, and
 * drop a port / IPv6 brackets. Idempotent.
 */
export function normalizeHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.length === 0) return UNKNOWN_HOST;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 ? trimmed.slice(1, end) : trimmed;
  }
  const colon = trimmed.indexOf(":");
  return colon > 0 ? trimmed.slice(0, colon) : trimmed;
}

/**
 * Hostname of a request URL.
 *
 * Uses the platform `URL` parser when available and falls back to a lenient
 * prefix regex, because a hand-built request may omit the scheme. Anything
 * unparsable maps to {@link UNKNOWN_HOST} (and therefore the unknown-host
 * policy) rather than skipping the governor.
 */
export function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.length > 0 ? parsed.hostname.toLowerCase() : UNKNOWN_HOST;
  } catch {
    // Not an absolute URL; fall through to the lenient parser.
  }
  const trimmed = url.trim();
  // A scheme with no host ("https://", "file://") has nothing to key on.
  if (trimmed.length === 0 || /^[A-Za-z][A-Za-z0-9+.-]*:\/\/$/.test(trimmed)) return UNKNOWN_HOST;
  const match = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)?(?:[^@/?#\s]+@)?(\[[^\]]+\]|[^/?#:\s]+)/.exec(
    trimmed,
  );
  const candidate = match?.[1];
  if (candidate === undefined) return UNKNOWN_HOST;
  const bare = candidate.startsWith("[") ? candidate.slice(1, -1) : candidate;
  return bare.length > 0 ? bare.toLowerCase() : UNKNOWN_HOST;
}

/** True when `host` is exactly `ruleHost` or one of its subdomains. */
export function matchesHostRule(host: string, ruleHost: string): boolean {
  const key = normalizeHost(host);
  const suffix = normalizeHost(ruleHost);
  return key === suffix || key.endsWith(`.${suffix}`);
}

/**
 * Most specific rule for a host (longest matching suffix wins), or `undefined`
 * when the host is unknown. Exported so operators/API can explain a decision.
 */
export function resolveHostRule(
  host: string,
  rules: readonly HostPolicyRule[] = DEFAULT_HOST_POLICY_RULES,
): HostPolicyRule | undefined {
  let best: HostPolicyRule | undefined;
  for (const rule of rules) {
    if (!matchesHostRule(host, rule.host)) continue;
    if (best === undefined || rule.host.length > best.host.length) best = rule;
  }
  return best;
}

/**
 * Global per-UTC-day request budget override for every host.
 *
 * The default table keeps conservative budgets (Biying 5,000/day) because the
 * same governor serves every capability chain. A **deliberate bulk backfill**
 * (e.g. the whole-market history ingest) needs a higher cap for one run, so the
 * operator can raise it explicitly:
 *
 * ```text
 * DATASOURCE_DAILY_BUDGET=20000 pnpm db:backfill:all
 * ```
 *
 * A non-positive or non-numeric value is ignored (the table value wins). This is
 * our own guard, not the vendor's: the vendor's licence limit (300/min) still
 * applies and the host interval keeps the cadence polite.
 */
function envPositiveInt(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function envDailyBudget(): number | undefined {
  return envPositiveInt("DATASOURCE_DAILY_BUDGET");
}

/**
 * Per-vendor call rules (数据源页面配置)，写成 `DATASOURCE_<VENDOR>_*` 环境变量：
 * - `DATASOURCE_BIYING_DAILY_BUDGET` / `DATASOURCE_BIYING_MIN_INTERVAL_MS`
 * - 复尧 FUYAO、Tushare、东财 EASTMONEY、腾讯 TENCENT、新浪 SINA 同理。
 *
 * 具体厂商优先于全局 `DATASOURCE_DAILY_BUDGET`，全局优先于内置表。
 */
const VENDOR_HOST_ENV: ReadonlyArray<readonly [string, string]> = [
  ["biyingapi.com", "BIYING"],
  ["fuyao.aicubes.cn", "FUYAO"],
  ["tushare.pro", "TUSHARE"],
  ["eastmoney.com", "EASTMONEY"],
  ["gtimg.cn", "TENCENT"],
  ["sina.com.cn", "SINA"],
  ["sinajs.cn", "SINA"],
];

function envHostOverride(host: string): HostPolicyOverride | undefined {
  const normalized = normalizeHost(host);
  for (const [suffix, prefix] of VENDOR_HOST_ENV) {
    if (normalized !== suffix && !normalized.endsWith(`.${suffix}`)) continue;
    const dailyBudget = envPositiveInt(`DATASOURCE_${prefix}_DAILY_BUDGET`);
    const minIntervalMs = envPositiveInt(`DATASOURCE_${prefix}_MIN_INTERVAL_MS`);
    if (dailyBudget === undefined && minIntervalMs === undefined) return undefined;
    return {
      ...(dailyBudget === undefined ? {} : { dailyBudget }),
      ...(minIntervalMs === undefined ? {} : { minIntervalMs }),
    };
  }
  return undefined;
}

/** Merge the baseline, the matched rule and any explicit override. */
export function resolveHostPolicy(
  host: string,
  options: {
    rules?: readonly HostPolicyRule[];
    overrides?: Readonly<Record<string, HostPolicyOverride>>;
    defaultPolicy?: HostPolicyOverride;
  } = {},
): HostPolicy {
  const rules = options.rules ?? DEFAULT_HOST_POLICY_RULES;
  const rule = resolveHostRule(host, rules);
  const override = options.overrides?.[normalizeHost(host)] ?? options.overrides?.[host];
  const configured: HostPolicy = {
    ...DEFAULT_HOST_POLICY,
    ...(options.defaultPolicy ?? {}),
    breaker: { ...DEFAULT_BREAKER_POLICY, ...(options.defaultPolicy?.breaker ?? {}) },
  };
  const hostEnv = envHostOverride(host);
  const base: HostPolicy = {
    minIntervalMs: hostEnv?.minIntervalMs ?? rule?.minIntervalMs ?? configured.minIntervalMs,
    dailyBudget:
      hostEnv?.dailyBudget ?? envDailyBudget() ?? rule?.dailyBudget ?? configured.dailyBudget,
    maxConcurrent: rule?.maxConcurrent ?? configured.maxConcurrent,
    jitterMs: rule?.jitterMs ?? configured.jitterMs,
    breaker: { ...configured.breaker, ...(rule?.breaker ?? {}) },
  };
  const merged: HostPolicy = {
    ...base,
    ...(override ?? {}),
    breaker: { ...base.breaker, ...(override?.breaker ?? {}) },
  };
  if (normalizeHost(host) === "vip.biyingapi.com") {
    merged.minIntervalMs = Math.max(21_000, merged.minIntervalMs);
    merged.maxConcurrent = 1;
  }
  return merged;
}

/** Outcome of one request, as `record` needs to see it. */
export interface HostRequestResult {
  /** True when the upstream produced a usable (2xx) response. */
  ok: boolean;
  /** HTTP status, when a response was received. */
  httpStatus?: number;
  /** Classified failure code, when no usable response was received. */
  errorCode?: DatasourceErrorCode;
}

/**
 * HTTP statuses that mean "the host is pushing back", not "this endpoint is
 * broken". 429 is explicit; 403 and 501 are what Eastmoney/Tencent return when
 * a source IP is being throttled or the request shape is refused.
 */
export const BLOCKING_HTTP_STATUSES: readonly number[] = [403, 429, 501];

/** Transport failures that mean the same thing as a block. */
export const BLOCKING_ERROR_CODES: readonly DatasourceErrorCode[] = [
  "network_error",
  "timeout",
  "rate_limited",
  "upstream_blocked",
];

const BLOCKING_STATUS_SET = new Set(BLOCKING_HTTP_STATUSES);
const BLOCKING_CODE_SET = new Set<DatasourceErrorCode>(BLOCKING_ERROR_CODES);

/** True when a failed request counts toward the breaker. */
export function isBlockingResult(result: HostRequestResult): boolean {
  if (result.ok) return false;
  if (result.httpStatus !== undefined && BLOCKING_STATUS_SET.has(result.httpStatus)) return true;
  return result.errorCode !== undefined && BLOCKING_CODE_SET.has(result.errorCode);
}

/** Circuit-breaker state; `half-open` lets exactly one probe through. */
export type BreakerState = "closed" | "open" | "half-open";

/** Read-only view of one host, for logs/API/tests. */
export interface HostState {
  host: string;
  policy: HostPolicy;
  inFlight: number;
  /** Lease start of the most recent request (ms since epoch). */
  lastStartedAt: number | undefined;
  /** Earliest time the next request may start (ms since epoch). */
  nextAllowedAt: number;
  /** UTC day index the budget counters belong to. */
  budgetDay: number;
  budgetUsed: number;
  /** Consecutive blocking failures (successes reset it). */
  consecutiveFailures: number;
  breaker: BreakerState;
  /** When the breaker was last opened (ms since epoch). */
  breakerOpenedAt: number | undefined;
  /** End of the current cooldown (ms since epoch). */
  breakerOpenUntil: number | undefined;
  /** Requests that received a lease. */
  totalRequests: number;
  /** Requests refused by the breaker/budget gate (never sent). */
  blockedRequests: number;
}

/** One granted request slot; `release` is idempotent. */
export interface HostLease {
  readonly host: string;
  /** Drop the in-flight slot; safe to call more than once. */
  release(): void;
}

export interface HostGovernorOptions {
  /** Injectable clock (ms since epoch); defaults to `Date.now`. */
  now?: () => number;
  /** Injectable wait; defaults to a real `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable jitter source in `[0, 1)`; defaults to `Math.random`. */
  random?: () => number;
  /** Replacement table; defaults to {@link DEFAULT_HOST_POLICY_RULES}. */
  rules?: readonly HostPolicyRule[];
  /** Per-host overrides (exact hostname or its normalised form). */
  overrides?: Readonly<Record<string, HostPolicyOverride>>;
  /** Baseline tweaks applied before rules and overrides. */
  defaultPolicy?: HostPolicyOverride;
}

const DAY_MS = 86_400_000;

/** UTC day index of a timestamp (budget window). */
export function utcDayOf(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

interface MutableHostState {
  host: string;
  policy: HostPolicy;
  inFlight: number;
  lastStartedAt: number | undefined;
  nextAllowedAt: number;
  budgetDay: number;
  budgetUsed: number;
  consecutiveFailures: number;
  breaker: BreakerState;
  breakerOpenedAt: number | undefined;
  breakerOpenUntil: number | undefined;
  halfOpenProbeInFlight: boolean;
  totalRequests: number;
  blockedRequests: number;
  /** Callers waiting for an in-flight slot; FIFO. */
  waiters: Array<() => void>;
}

/**
 * Per-host gatekeeper for outbound requests.
 *
 * Usage:
 * ```ts
 * const lease = await governor.acquire(host);
 * try {
 *   const response = await fetch(url);
 *   governor.record(host, { ok: response.ok, httpStatus: response.status });
 * } catch (error) {
 *   governor.record(host, { ok: false, errorCode: "network_error" });
 *   throw error;
 * } finally {
 *   lease.release();
 * }
 * ```
 *
 * `acquire` is the only rejecting method: it refuses (`host_blocked`) while the
 * host's breaker is open, refuses (`rate_limited`) when the daily budget is
 * spent or the half-open probe slot is taken, and otherwise waits for its turn.
 */
export class HostGovernor {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly rules: readonly HostPolicyRule[];
  private readonly overrides: Readonly<Record<string, HostPolicyOverride>>;
  private readonly defaultPolicy: HostPolicyOverride;
  private readonly hosts = new Map<string, MutableHostState>();

  constructor(options: HostGovernorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.rules = options.rules ?? DEFAULT_HOST_POLICY_RULES;
    this.overrides = options.overrides ?? {};
    this.defaultPolicy = options.defaultPolicy ?? {};
  }

  /** Effective policy of a host (table → defaults → override). */
  policyFor(host: string): HostPolicy {
    return this.ensureState(host).policy;
  }

  /** Snapshot of one host's counters, safe to log or serialise. */
  state(host: string): HostState {
    const state = this.ensureState(host);
    return snapshot(state, this.now());
  }

  /** Snapshots of every host touched so far, sorted by hostname. */
  hostStates(): HostState[] {
    const nowMs = this.now();
    return [...this.hosts.values()]
      .map((state) => snapshot(state, nowMs))
      .sort((left, right) => left.host.localeCompare(right.host));
  }

  /**
   * Take a lease for one request to `host`.
   *
   * Waits for the host's turn (concurrency slot, then the minimum interval plus
   * jitter), spends one unit of the daily budget and returns a lease the caller
   * must release. Refuses without sending anything when the breaker is open
   * (`host_blocked`) or the budget is exhausted (`rate_limited`).
   */
  async acquire(host: string): Promise<HostLease> {
    const state = this.enter(host);
    const nowMs = this.now();
    this.assertAllowed(state);
    if (this.mayStartNow(state, nowMs)) {
      state.inFlight += 1;
      return this.grant(state, nowMs);
    }

    const probe = state.breaker === "half-open";
    try {
      await this.takeSlot(state, state.policy.maxConcurrent);
      // A prior holder may have spent the remaining budget or tripped the breaker.
      if (!probe) this.assertAllowed(state);
      const waitMs = state.nextAllowedAt - this.now();
      if (waitMs > 0) await this.sleep(waitMs);
      if (!probe) this.assertAllowed(state);
    } catch (error) {
      // A custom sleep may reject; never leak the slot or the half-open probe.
      if (probe) state.halfOpenProbeInFlight = false;
      this.releaseSlot(state);
      throw error;
    }
    return this.grant(state, this.now());
  }

  /**
   * Synchronous fast path used by the execution chain.
   *
   * Returns a lease when the request can start in the current tick (the common
   * "first request to a host, no breaker, budget available" case), so enabling
   * politeness does not push every call behind a microtask. Returns `undefined`
   * when the host would require waiting *or* would be refused — the caller then
   * awaits {@link acquire}, which produces the classified error.
   */
  acquireNow(host: string): HostLease | undefined {
    const state = this.enter(host);
    const nowMs = this.now();
    if (!this.mayStartNow(state, nowMs)) return undefined;
    this.assertAllowed(state);
    state.inFlight += 1;
    return this.grant(state, nowMs);
  }

  /**
   * Feed the outcome of one request back to the host's health counters.
   *
   * - success → clears the consecutive-failure count and closes a half-open
   *   breaker (the probe passed);
   * - 429/403/501 or a network/timeout failure → counts as a consecutive
   *   blocking failure and opens the breaker at the threshold (a failed
   *   half-open probe re-opens it immediately);
   * - any other failure (5xx, schema drift, caller cancellation) → neither
   *   increments nor resets the count: only a success proves the host healthy.
   *
   * Never throws; returns the resulting snapshot.
   */
  record(host: string, result: HostRequestResult): HostState {
    const state = this.ensureState(host);
    const nowMs = this.now();
    this.refreshBudget(state, nowMs);

    if (result.ok) {
      state.consecutiveFailures = 0;
      state.halfOpenProbeInFlight = false;
      this.closeBreaker(state);
      return snapshot(state, nowMs);
    }

    state.halfOpenProbeInFlight = false;
    if (isBlockingResult(result)) {
      state.consecutiveFailures += 1;
      if (state.breaker === "half-open") {
        this.openBreaker(state, nowMs);
      } else if (state.consecutiveFailures >= state.policy.breaker.failureThreshold) {
        this.openBreaker(state, nowMs);
      }
    } else if (state.breaker === "half-open") {
      // The probe got *an* answer but not a healthy one; stay conservative.
      this.openBreaker(state, nowMs);
    }
    return snapshot(state, nowMs);
  }

  /** Forget one host's counters (or every host when called without arguments). */
  reset(host?: string): void {
    if (host === undefined) this.hosts.clear();
    else this.hosts.delete(normalizeHost(host));
  }

  /**
   * Normalise, refresh the daily window/breaker and return the mutable state.
   * Shared by `acquire` and `acquireNow`; performs no admission decision.
   */
  private enter(host: string): MutableHostState {
    const state = this.ensureState(host);
    const nowMs = this.now();
    this.refreshBudget(state, nowMs);
    this.refreshBreaker(state, nowMs);
    return state;
  }

  /**
   * Throw when the request must not be sent, and reserve the single half-open
   * probe. Callers then check {@link mayStartNow} before granting.
   */
  private assertAllowed(state: MutableHostState): void {
    if (state.breaker === "open") {
      state.blockedRequests += 1;
      throw new DatasourceError(
        "host_blocked",
        `Host "${state.host}" is circuit-broken${
          state.breakerOpenUntil === undefined
            ? ""
            : ` until ${new Date(state.breakerOpenUntil).toISOString()}`
        } after ${state.consecutiveFailures} consecutive blocking failures; the request was not sent.`,
      );
    }

    if (state.budgetUsed >= state.policy.dailyBudget) {
      state.blockedRequests += 1;
      throw new DatasourceError(
        "rate_limited",
        `Host "${state.host}" exhausted its daily request budget (${state.policy.dailyBudget}/day); the request was not sent.`,
      );
    }

    // Half-open: let exactly one probe through. Reserve the slot *before* any
    // await so two concurrent callers cannot both believe they are the probe.
    if (state.breaker === "half-open") {
      if (state.halfOpenProbeInFlight) {
        state.blockedRequests += 1;
        throw new DatasourceError(
          "rate_limited",
          `Host "${state.host}" is half-open and its single probe request is already in flight; the request was not sent.`,
        );
      }
      state.halfOpenProbeInFlight = true;
    }
  }

  /** True when a lease can be granted in this tick without waiting. */
  private mayStartNow(state: MutableHostState, nowMs: number): boolean {
    return (
      state.breaker === "closed" &&
      state.budgetUsed < state.policy.dailyBudget &&
      state.inFlight < state.policy.maxConcurrent &&
      state.nextAllowedAt <= nowMs
    );
  }

  /** Book the request start and hand out the lease. */
  private grant(state: MutableHostState, nowMs: number): HostLease {
    const startedAt = Math.max(nowMs, state.nextAllowedAt);
    state.budgetUsed += 1;
    state.totalRequests += 1;
    state.lastStartedAt = startedAt;
    state.nextAllowedAt =
      startedAt + state.policy.minIntervalMs + jitterOf(state.policy, this.random);
    let released = false;
    return {
      host: state.host,
      release: () => {
        if (released) return;
        released = true;
        this.releaseSlot(state);
      },
    };
  }

  private ensureState(host: string): MutableHostState {
    const key = normalizeHost(host);
    const existing = this.hosts.get(key);
    if (existing) return existing;
    const state: MutableHostState = {
      host: key,
      policy: resolveHostPolicy(key, {
        rules: this.rules,
        overrides: this.overrides,
        defaultPolicy: this.defaultPolicy,
      }),
      inFlight: 0,
      lastStartedAt: undefined,
      nextAllowedAt: 0,
      budgetDay: utcDayOf(this.now()),
      budgetUsed: 0,
      consecutiveFailures: 0,
      breaker: "closed",
      breakerOpenedAt: undefined,
      breakerOpenUntil: undefined,
      halfOpenProbeInFlight: false,
      totalRequests: 0,
      blockedRequests: 0,
      waiters: [],
    };
    this.hosts.set(key, state);
    return state;
  }

  /** Roll the daily window over when the UTC day changes. */
  private refreshBudget(state: MutableHostState, nowMs: number): void {
    const day = utcDayOf(nowMs);
    if (state.budgetDay !== day) {
      state.budgetDay = day;
      state.budgetUsed = 0;
    }
  }

  /** Move an expired `open` breaker to `half-open`. */
  private refreshBreaker(state: MutableHostState, nowMs: number): void {
    if (state.breaker !== "open") return;
    if (state.breakerOpenUntil !== undefined && nowMs >= state.breakerOpenUntil) {
      state.breaker = "half-open";
      state.halfOpenProbeInFlight = false;
    }
  }

  private openBreaker(state: MutableHostState, nowMs: number): void {
    state.breaker = "open";
    state.breakerOpenedAt = nowMs;
    state.breakerOpenUntil = nowMs + state.policy.breaker.cooldownMs;
    state.halfOpenProbeInFlight = false;
  }

  private closeBreaker(state: MutableHostState): void {
    state.breaker = "closed";
    state.breakerOpenedAt = undefined;
    state.breakerOpenUntil = undefined;
  }

  /**
   * Reserve one in-flight slot; queues on the host's FIFO when at the ceiling.
   * The slot is counted as taken as soon as it is granted (not when the caller
   * starts the request), so two waiters cannot both see a free slot.
   */
  private takeSlot(state: MutableHostState, maxConcurrent: number): Promise<void> {
    if (state.inFlight < maxConcurrent) {
      state.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      state.waiters.push(() => {
        state.inFlight += 1;
        resolve();
      });
    });
  }

  private releaseSlot(state: MutableHostState): void {
    state.inFlight = Math.max(0, state.inFlight - 1);
    const next = state.waiters.shift();
    if (!next) return;
    next();
  }
}

/** Factory mirroring the other `create*` helpers in the repo. */
export function createHostGovernor(options: HostGovernorOptions = {}): HostGovernor {
  return new HostGovernor(options);
}

function jitterOf(policy: HostPolicy, random: () => number): number {
  if (policy.jitterMs <= 0) return 0;
  const sample = Math.min(Math.max(random(), 0), 0.999_999);
  return Math.floor(sample * (policy.jitterMs + 1));
}

function snapshot(state: MutableHostState, nowMs: number): HostState {
  const breaker: BreakerState =
    state.breaker === "open" &&
    state.breakerOpenUntil !== undefined &&
    nowMs >= state.breakerOpenUntil
      ? "half-open"
      : state.breaker;
  return {
    host: state.host,
    policy: { ...state.policy, breaker: { ...state.policy.breaker } },
    inFlight: state.inFlight,
    lastStartedAt: state.lastStartedAt,
    nextAllowedAt: state.nextAllowedAt,
    budgetDay: state.budgetDay,
    budgetUsed: state.budgetUsed,
    consecutiveFailures: state.consecutiveFailures,
    breaker,
    breakerOpenedAt: state.breakerOpenedAt,
    breakerOpenUntil: state.breakerOpenUntil,
    totalRequests: state.totalRequests,
    blockedRequests: state.blockedRequests,
  };
}
