import type { ZodError } from "zod";

/**
 * Every failure of the datasource layer is classified, never a bare `Error`.
 *
 * The code is what callers branch on (HTTP status mapping, probe tiering,
 * agent tool error messages); the message is for humans and always names the
 * endpoint involved. Keep the set closed rather than inventing ad-hoc codes at
 * a call site.
 */
export const DATASOURCE_ERROR_CODES = [
  "unknown_endpoint",
  "duplicate_endpoint",
  "blocked_endpoint",
  "invalid_params",
  "invalid_request",
  "invalid_definition",
  "no_transport",
  "network_error",
  "timeout",
  "aborted",
  "http_error",
  /**
   * The upstream asked us to slow down (HTTP 429) or the host's own daily
   * budget/circuit breaker refused the request before it was sent.
   */
  "rate_limited",
  /**
   * The upstream refused the client itself (HTTP 403/501): the host is treating
   * this caller as unwanted traffic, not merely failing one endpoint.
   */
  "upstream_blocked",
  /**
   * The host's circuit breaker is open after repeated blocking failures; the
   * request was not sent. Distinct from `rate_limited` so callers can tell
   * "slow down" from "we already gave up on this host for the cooldown".
   */
  "host_blocked",
  "decode_error",
  "schema_error",
] as const;

export type DatasourceErrorCode = (typeof DATASOURCE_ERROR_CODES)[number];

export interface DatasourceErrorOptions {
  /** Underlying cause, preserved for logs (never serialised to clients). */
  cause?: unknown;
  /** Upstream HTTP status, when a response was actually received. */
  httpStatus?: number;
  /** Flattened validation problems, one line per issue. */
  issues?: readonly string[];
}

export class DatasourceError extends Error {
  readonly code: DatasourceErrorCode;

  /** Upstream HTTP status when known; `undefined` for transport/validation failures. */
  readonly httpStatus?: number;

  /** Human-readable validation issues (`path: message`), when relevant. */
  readonly issues?: readonly string[];

  constructor(code: DatasourceErrorCode, message: string, options: DatasourceErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DatasourceError";
    this.code = code;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.issues !== undefined) this.issues = options.issues;
  }
}

/** Refusals that should end the current same-source batch, not just skip a ticker. */
export function stopFeed(error: unknown) {
  return (
    error instanceof DatasourceError &&
    [
      "upstream_blocked",
      "rate_limited",
      "host_blocked",
      "blocked_endpoint",
      "aborted",
      "invalid_request",
      "invalid_params",
    ].includes(error.code)
  );
}

/**
 * Flatten a Zod error into `path: message; path: message`.
 *
 * Shared by every boundary that surfaces a schema failure so the wording stays
 * identical in API errors, probe results and test assertions.
 */
export function formatIssues(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/** Flattened paths of a Zod error, for machine-readable error payloads. */
export function issuePaths(error: ZodError): string[] {
  return error.issues.map((issue) => (issue.path.length > 0 ? issue.path.join(".") : "(root)"));
}
