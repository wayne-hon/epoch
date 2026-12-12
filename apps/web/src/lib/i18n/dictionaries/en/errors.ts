/**
 * API error copy, keyed by the server's error `code` and the transport outcome.
 *
 * Mirror of the Chinese domain file: `lib/api-error.ts` maps a thrown error's
 * code (or HTTP status) onto `errors.<CODE>` and falls back to `errors.UNKNOWN`
 * while keeping the server's original sentence for the folded "server detail"
 * disclosure.
 */
export const errors = {
  "errors.UNAUTHORIZED": "Please sign in to continue.",
  "errors.FORBIDDEN": "This account does not have access to the requested resource.",
  "errors.FORBIDDEN_ROLE":
    "This action needs the {required} role or higher; the current role is {actual}.",
  "errors.FORBIDDEN_ROLE.generic": "This action needs a higher role than the current account has.",
  "errors.NOT_FOUND": "The requested resource does not exist; it may have been removed.",
  "errors.BAD_REQUEST": "The request was rejected as invalid. Check the values and try again.",
  "errors.CONFLICT": "The current state does not allow this action. Refresh and try again.",
  "errors.UNPROCESSABLE_ENTITY":
    "The request was understood but cannot be processed in the current state.",
  "errors.RATE_LIMITED": "Too many requests. Please try again shortly.",
  "errors.BUDGET_EXCEEDED":
    "The token budget for this session is exhausted (remaining {remaining}). Start a new session or raise the budget.",
  "errors.BUDGET_EXCEEDED.generic":
    "The token budget for this session is exhausted. Start a new session or raise the budget.",
  "errors.KILL_SWITCH_ACTIVE":
    "The platform is frozen (KILL SWITCH active); writes are locked until it is reset.",
  "errors.PROBE_IN_PROGRESS": "A data-source probe is already running. Wait for it to finish.",
  "errors.UNSUPPORTED_MARKET": "This market is not supported.",
  "errors.INTERNAL_ERROR": "The server hit an internal error. Please try again later.",
  "errors.UPSTREAM_UNAVAILABLE":
    "An upstream data source is unavailable. Please try again shortly.",
  "errors.NETWORK": "Cannot reach the API. Check that the server is running and try again.",
  "errors.TIMEOUT": "The request timed out. Please try again.",
  "errors.UNKNOWN": "The request failed. Please try again.",
  "errors.SERVER_DETAIL": "Server detail (raw response)",
  "errors.SERVER_NOTE": "Server note",
} as const;
