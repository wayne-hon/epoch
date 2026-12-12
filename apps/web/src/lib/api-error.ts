import type { TranslationKey } from "./i18n/dictionary";

/**
 * Turns any thrown API error into localized copy.
 *
 * Errors reach the browser in several shapes, and none of them is UI copy:
 *
 * - `ApiClientError` from `lib/api.ts` (`message`, `status`, `code`);
 * - a bare `Error` whose `message` is the raw JSON body (older `fetch` call
 *   sites, or a proxy that forwards the body as text);
 * - a thrown `{ error: { code, message, details } }` envelope;
 * - a transport failure (`TypeError: Failed to fetch`) or an abort/timeout.
 *
 * `localizeApiError` normalises code/status first, then maps the code onto
 * `errors.<CODE>`; the server's original sentence is kept in `details` and can
 * be folded into a "server detail" disclosure instead of leaking as the primary
 * message.
 */

/** The slice of `t` this module needs; keeps it usable outside React. */
export type ApiErrorTranslate = (
  key: TranslationKey,
  params?: Record<string, string | number>,
) => string;

/** Codes the web app knows how to explain (plus the transport outcomes). */
export const API_ERROR_CODES = [
  "UNAUTHORIZED",
  "FORBIDDEN",
  "FORBIDDEN_ROLE",
  "NOT_FOUND",
  "BAD_REQUEST",
  "CONFLICT",
  "UNPROCESSABLE_ENTITY",
  "RATE_LIMITED",
  "BUDGET_EXCEEDED",
  "KILL_SWITCH_ACTIVE",
  "PROBE_IN_PROGRESS",
  "UNSUPPORTED_MARKET",
  "INTERNAL_ERROR",
  "UPSTREAM_UNAVAILABLE",
  "NETWORK",
  "TIMEOUT",
  "UNKNOWN",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ParsedApiError {
  /** Normalised code: one of {@link API_ERROR_CODES}. */
  code: ApiErrorCode;
  /** HTTP status when the error came from a response, else `null`. */
  status: number | null;
  /** The server's (or the transport's) original sentence, else `null`. */
  rawMessage: string | null;
  /** Scalar fields of the server's `details` (e.g. `required`, `remaining`). */
  params: Record<string, string | number>;
}

export interface LocalizedApiError extends ParsedApiError {
  /** Localized, user-facing sentence. */
  message: string;
  /** Raw server text for the folded disclosure; `null` when there is none. */
  details: string | null;
}

/** Codes whose message has a useful server payload and a parameterless twin. */
const PARAMETERIZED_KEYS: Partial<
  Record<
    ApiErrorCode,
    { key: TranslationKey; generic: TranslationKey; required: readonly string[] }
  >
> = {
  FORBIDDEN_ROLE: {
    key: "errors.FORBIDDEN_ROLE",
    generic: "errors.FORBIDDEN_ROLE.generic",
    required: ["required", "actual"],
  },
  BUDGET_EXCEEDED: {
    key: "errors.BUDGET_EXCEEDED",
    generic: "errors.BUDGET_EXCEEDED.generic",
    required: ["remaining"],
  },
};

type PlainCode = Exclude<ApiErrorCode, "FORBIDDEN_ROLE" | "BUDGET_EXCEEDED">;

const CODE_KEYS: Record<PlainCode, TranslationKey> = {
  UNAUTHORIZED: "errors.UNAUTHORIZED",
  FORBIDDEN: "errors.FORBIDDEN",
  NOT_FOUND: "errors.NOT_FOUND",
  BAD_REQUEST: "errors.BAD_REQUEST",
  CONFLICT: "errors.CONFLICT",
  UNPROCESSABLE_ENTITY: "errors.UNPROCESSABLE_ENTITY",
  RATE_LIMITED: "errors.RATE_LIMITED",
  KILL_SWITCH_ACTIVE: "errors.KILL_SWITCH_ACTIVE",
  PROBE_IN_PROGRESS: "errors.PROBE_IN_PROGRESS",
  UNSUPPORTED_MARKET: "errors.UNSUPPORTED_MARKET",
  INTERNAL_ERROR: "errors.INTERNAL_ERROR",
  UPSTREAM_UNAVAILABLE: "errors.UPSTREAM_UNAVAILABLE",
  NETWORK: "errors.NETWORK",
  TIMEOUT: "errors.TIMEOUT",
  UNKNOWN: "errors.UNKNOWN",
};

/**
 * Server codes that are not the public contract but appear in practice: Hono's
 * transport fallbacks, the `INTERNAL_SERVER_ERROR` the API's error handler emits,
 * and a few historical spellings.
 */
const CODE_ALIASES: Record<string, ApiErrorCode> = {
  INTERNAL_SERVER_ERROR: "INTERNAL_ERROR",
  SERVER_ERROR: "INTERNAL_ERROR",
  VALIDATION_ERROR: "BAD_REQUEST",
  INVALID_REQUEST: "BAD_REQUEST",
  NETWORK_ERROR: "NETWORK",
  TIMEOUT_ERROR: "TIMEOUT",
};

/** Status → code, used when the body carries no usable `error.code`. */
const STATUS_CODES: Record<number, ApiErrorCode> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  408: "TIMEOUT",
  409: "CONFLICT",
  422: "UNPROCESSABLE_ENTITY",
  423: "KILL_SWITCH_ACTIVE",
  429: "RATE_LIMITED",
  500: "INTERNAL_ERROR",
  501: "INTERNAL_ERROR",
  502: "UPSTREAM_UNAVAILABLE",
  503: "UPSTREAM_UNAVAILABLE",
  504: "TIMEOUT",
};

const KNOWN_CODES = new Set<string>(API_ERROR_CODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `"forbiddenRole"`, `"forbidden-role"` and `"FORBIDDEN_ROLE"` all normalise. */
function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll(/[^A-Za-z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "")
    .toUpperCase();
  return normalized.length > 0 ? normalized : null;
}

function readStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 100 && value <= 599) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) return Number(value);
  return null;
}

/** The body may be wrapped as `{ error: { ... } }` (the API's envelope). */
function envelopeOf(body: Record<string, unknown>): Record<string, unknown> {
  const nested = body.error;
  return isRecord(nested) ? nested : body;
}

/** Parses a JSON-string message; anything else (plain copy) yields `null`. */
function tryJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Keeps the scalar `details` a message can interpolate. */
function collectParams(details: unknown): Record<string, string | number> {
  if (!isRecord(details)) return {};
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === "string" && value.length > 0) params[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) params[key] = value;
  }
  return params;
}

function messageOf(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return null;
}

function nameOf(error: unknown): string {
  return isRecord(error) && typeof error.name === "string" ? error.name : "";
}

function isNetworkFailure(error: unknown): boolean {
  if (nameOf(error) === "NetworkError") return true;
  const message = messageOf(error) ?? "";
  return /failed to fetch|fetch failed|network\s*error|load failed|econnrefused|econnreset|enotfound|socket hang up|connection refused/i.test(
    message,
  );
}

function isTimeoutFailure(error: unknown): boolean {
  const name = nameOf(error);
  if (name === "TimeoutError") return true;
  const message = messageOf(error) ?? "";
  if (/timed?\s*out|timeout/i.test(message)) return true;
  return name === "AbortError" && /abort/i.test(message) && /time/i.test(message);
}

/**
 * Normalises any thrown value into code / status / raw message / params.
 *
 * Never throws: an unparseable value degrades to `UNKNOWN` with the value's
 * string form kept as the raw message.
 */
export function parseApiError(error: unknown): ParsedApiError {
  let status: number | null = null;
  let code: string | null = null;
  let rawMessage: string | null = null;
  let details: unknown = null;

  if (isRecord(error)) {
    status = readStatus(error.status) ?? readStatus(error.statusCode);
    const envelope = envelopeOf(error);
    code = normalizeCode(envelope.code);
    rawMessage = messageOf(envelope);
    details = envelope.details;
  } else {
    rawMessage = messageOf(error);
  }

  // The message itself may be the raw JSON body; unwrap it when it parses.
  if (rawMessage) {
    const body = tryJson(rawMessage);
    if (body) {
      const envelope = envelopeOf(body);
      code = code ?? normalizeCode(envelope.code);
      const bodyMessage = messageOf(envelope);
      if (bodyMessage) rawMessage = bodyMessage;
      details = details ?? envelope.details;
    }
  }

  const network = isNetworkFailure(error);
  const timeout = !network && isTimeoutFailure(error);

  let resolved: ApiErrorCode;
  const aliased = code ? CODE_ALIASES[code] : undefined;
  const statusCode = status !== null ? STATUS_CODES[status] : undefined;
  if (code && KNOWN_CODES.has(code)) {
    resolved = code as ApiErrorCode;
  } else if (aliased) {
    resolved = aliased;
  } else if (statusCode) {
    // A concrete HTTP status is stronger evidence than a substring in the body.
    resolved = statusCode;
  } else if (network) {
    resolved = "NETWORK";
  } else if (timeout) {
    resolved = "TIMEOUT";
  } else {
    resolved = "UNKNOWN";
  }

  return {
    code: resolved,
    status,
    rawMessage,
    params: collectParams(details),
  };
}

/** Returns the HTTP status of an error, or `null` for transport failures. */
export function apiErrorStatus(error: unknown): number | null {
  return parseApiError(error).status;
}

/** The mapped i18n key for a code; exported for tests and diagnostics. */
export function apiErrorKey(code: ApiErrorCode): TranslationKey {
  const parameterized = PARAMETERIZED_KEYS[code];
  if (parameterized) return parameterized.key;
  return CODE_KEYS[code as PlainCode] ?? "errors.UNKNOWN";
}

/**
 * Localizes a thrown API error.
 *
 * The primary message is always dictionary copy; the server's original sentence
 * is preserved separately in `details` so the UI can fold it under a "server
 * detail" summary instead of showing raw English as the main explanation.
 */
export function localizeApiError(error: unknown, t: ApiErrorTranslate): LocalizedApiError {
  const parsed = parseApiError(error);
  const parameterized = PARAMETERIZED_KEYS[parsed.code];

  let message: string;
  if (parameterized) {
    const complete = parameterized.required.every((name) => parsed.params[name] !== undefined);
    message = complete ? t(parameterized.key, parsed.params) : t(parameterized.generic);
  } else {
    message = t(CODE_KEYS[parsed.code as PlainCode] ?? "errors.UNKNOWN");
  }

  const details =
    parsed.rawMessage && parsed.rawMessage.trim().length > 0 ? parsed.rawMessage : null;
  return { ...parsed, message, details };
}
