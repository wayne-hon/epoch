/**
 * Outbound alerts for operational events that a human must see: a frozen kill
 * switch, a broken data source, a probe sweep that starts failing.
 *
 * Delivery is best-effort and deliberately dumb: one webhook URL, JSON body,
 * short timeout, no retries inside the request path. Missing configuration is a
 * normal state (local dev), and a failing webhook must never break the caller —
 * an alert channel that can take the API down is worse than no alert channel.
 */

export type AlertSeverity = "info" | "warning" | "critical";

export interface AlertEvent {
  /** Stable machine name, e.g. `risk.kill_switch`, `datasource.probe_failed`. */
  event: string;
  severity: AlertSeverity;
  /** One-line human summary. */
  message: string;
  /** Structured context; must not contain credentials or raw user data. */
  context?: Record<string, unknown>;
}

export interface AlerterOptions {
  /** Webhook endpoint. Empty/undefined disables delivery (log-only mode). */
  webhookUrl?: string;
  /** Injectable transport for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic dedupe. */
  now?: () => number;
  /** Suppress identical events within this window. Default 60s. */
  dedupeWindowMs?: number;
  /** Route for the log fallback. Defaults to a no-op. */
  log?: (line: string, payload: Record<string, unknown>) => void;
  /** Per-request timeout. Default 5s. */
  timeoutMs?: number;
}

export interface Alerter {
  /** Fire-and-forget: returns whether a delivery was attempted (not whether it succeeded). */
  send: (event: AlertEvent) => boolean;
  enabled: boolean;
}

const DEFAULT_DEDUPE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

export function createAlerter(options: AlerterOptions = {}): Alerter {
  const webhookUrl = options.webhookUrl?.trim() ?? "";
  const enabled = webhookUrl.length > 0;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const log = options.log ?? (() => {});
  const lastSent = new Map<string, number>();

  return {
    enabled,
    send(event) {
      const key = `${event.event}|${event.message}`;
      const at = now();
      const previous = lastSent.get(key);
      if (previous !== undefined && at - previous < dedupeWindowMs) return false;
      lastSent.set(key, at);

      const payload = {
        event: event.event,
        severity: event.severity,
        message: event.message,
        context: event.context ?? {},
        sentAt: new Date(at).toISOString(),
      };

      if (!enabled || fetchImpl === undefined) {
        log(`[alert] ${event.severity} ${event.event}: ${event.message}`, payload);
        return false;
      }

      // Intentionally not awaited: callers are on request/command paths and must
      // not block on (or fail because of) the alerting channel.
      void Promise.resolve()
        .then(() =>
          fetchImpl(webhookUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          }),
        )
        .catch((error: unknown) => {
          log("[alert] delivery failed", {
            event: event.event,
            error: error instanceof Error ? error.message : String(error),
          });
        });

      return true;
    },
  };
}
