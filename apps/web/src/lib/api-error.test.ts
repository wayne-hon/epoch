import { describe, expect, it } from "vitest";
import { apiErrorKey, apiErrorStatus, localizeApiError, parseApiError } from "./api-error";
import { en } from "./i18n/dictionaries/en";
import { zh } from "./i18n/dictionaries/zh";
import type { Dictionary } from "./i18n/dictionary";
import { translate } from "./i18n/labels";

/** `t` bound to a dictionary: the same interpolation the app uses. */
function translator(dictionary: Dictionary) {
  return (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
    translate(dictionary, key, params);
}

const t = translator(zh);
const tEn = translator(en);

/** Minimal stand-in for `ApiClientError` (same own fields). */
function apiError(message: string, status: number | null, code: string | null): Error {
  const error = new Error(message) as Error & { status?: number | null; code?: string | null };
  error.name = "ApiClientError";
  if (status !== null) error.status = status;
  if (code !== null) error.code = code;
  return error;
}

describe("parseApiError", () => {
  it("reads status and code off an ApiClientError", () => {
    expect(parseApiError(apiError("nope", 403, "FORBIDDEN"))).toEqual({
      code: "FORBIDDEN",
      status: 403,
      rawMessage: "nope",
      params: {},
    });
  });

  it("normalises case and separators in the code", () => {
    expect(parseApiError(apiError("x", 422, "forbidden-role")).code).toBe("FORBIDDEN_ROLE");
    expect(parseApiError(apiError("x", 400, "killSwitchActive")).code).toBe("KILL_SWITCH_ACTIVE");
  });

  it("unwraps a JSON message body and its details", () => {
    const body = JSON.stringify({
      error: {
        code: "BUDGET_EXCEEDED",
        message: "Token budget exhausted",
        details: { limit: 100, used: 100, remaining: 0 },
      },
    });

    const parsed = parseApiError(new Error(body));
    expect(parsed.code).toBe("BUDGET_EXCEEDED");
    expect(parsed.status).toBeNull();
    expect(parsed.rawMessage).toBe("Token budget exhausted");
    expect(parsed.params).toEqual({ limit: 100, used: 100, remaining: 0 });
  });

  it("accepts a thrown { error: { ... } } envelope", () => {
    const parsed = parseApiError({
      status: 423,
      error: { code: "KILL_SWITCH_ACTIVE", message: "Platform is frozen" },
    });
    expect(parsed).toMatchObject({ code: "KILL_SWITCH_ACTIVE", status: 423 });
    expect(parsed.rawMessage).toBe("Platform is frozen");
  });

  it("derives the code from the HTTP status when the body has none", () => {
    expect(parseApiError(apiError("Request failed", 401, "REQUEST_FAILED")).code).toBe(
      "UNAUTHORIZED",
    );
    expect(parseApiError(apiError("Request failed", 404, "REQUEST_FAILED")).code).toBe("NOT_FOUND");
    expect(parseApiError(apiError("Request failed", 500, "REQUEST_FAILED")).code).toBe(
      "INTERNAL_ERROR",
    );
    expect(parseApiError(apiError("Request failed", 423, null)).code).toBe("KILL_SWITCH_ACTIVE");
    expect(parseApiError(apiError("Request failed", 429, null)).code).toBe("RATE_LIMITED");
  });

  it("aliases server internal code spellings", () => {
    expect(parseApiError(apiError("boom", 500, "INTERNAL_SERVER_ERROR")).code).toBe(
      "INTERNAL_ERROR",
    );
    expect(parseApiError(apiError("bad json", 400, "VALIDATION_ERROR")).code).toBe("BAD_REQUEST");
  });

  it("classifies a network failure", () => {
    const parsed = parseApiError(new TypeError("Failed to fetch"));
    expect(parsed).toMatchObject({ code: "NETWORK", status: null });
  });

  it("classifies a timeout", () => {
    const error = new Error("The operation timed out.");
    error.name = "TimeoutError";
    expect(parseApiError(error).code).toBe("TIMEOUT");
  });

  it("falls back to UNKNOWN for an unrecognised code without a status", () => {
    const parsed = parseApiError(apiError("weird", null, "SOMETHING_NEW"));
    expect(parsed.code).toBe("UNKNOWN");
    expect(parsed.rawMessage).toBe("weird");
  });

  it("never throws on a non-error value", () => {
    expect(parseApiError("plain string").rawMessage).toBe("plain string");
    expect(parseApiError(undefined)).toMatchObject({ code: "UNKNOWN", status: null });
  });
});

describe("localizeApiError", () => {
  it.each([
    ["UNAUTHORIZED", 401, "errors.UNAUTHORIZED"],
    ["FORBIDDEN", 403, "errors.FORBIDDEN"],
    ["NOT_FOUND", 404, "errors.NOT_FOUND"],
    ["BAD_REQUEST", 400, "errors.BAD_REQUEST"],
    ["CONFLICT", 409, "errors.CONFLICT"],
    ["UNPROCESSABLE_ENTITY", 422, "errors.UNPROCESSABLE_ENTITY"],
    ["RATE_LIMITED", 429, "errors.RATE_LIMITED"],
    ["KILL_SWITCH_ACTIVE", 423, "errors.KILL_SWITCH_ACTIVE"],
    ["PROBE_IN_PROGRESS", 409, "errors.PROBE_IN_PROGRESS"],
    ["UNSUPPORTED_MARKET", 400, "errors.UNSUPPORTED_MARKET"],
    ["INTERNAL_ERROR", 500, "errors.INTERNAL_ERROR"],
    ["UPSTREAM_UNAVAILABLE", 502, "errors.UPSTREAM_UNAVAILABLE"],
  ])("maps %s to its dictionary copy", (code, status, key) => {
    const localized = localizeApiError(apiError("raw server sentence", status, code), t);
    expect(localized.message).toBe(zh[key as keyof typeof zh]);
    expect(localized.details).toBe("raw server sentence");
  });

  it("interpolates required/actual when they are in details", () => {
    const localized = localizeApiError(
      {
        status: 403,
        error: {
          code: "FORBIDDEN_ROLE",
          message: "role denied",
          details: { required: "approver", actual: "researcher" },
        },
      },
      t,
    );
    expect(localized.message).toBe(
      translate(zh, "errors.FORBIDDEN_ROLE", { required: "approver", actual: "researcher" }),
    );
  });

  it("falls back to the parameterless FORBIDDEN_ROLE copy", () => {
    const localized = localizeApiError(apiError("role denied", 403, "FORBIDDEN_ROLE"), t);
    expect(localized.message).toBe(zh["errors.FORBIDDEN_ROLE.generic"]);
  });

  it("interpolates the remaining budget and falls back when it is absent", () => {
    const withParams = localizeApiError(
      {
        status: 429,
        error: {
          code: "BUDGET_EXCEEDED",
          message: "Token budget exhausted",
          details: { used: 1000, limit: 1000, remaining: 0 },
        },
      },
      t,
    );
    expect(withParams.message).toBe(translate(zh, "errors.BUDGET_EXCEEDED", { remaining: 0 }));
    expect(withParams.message).toContain("0");

    const withoutParams = localizeApiError(apiError("budget", 429, "BUDGET_EXCEEDED"), t);
    expect(withoutParams.message).toBe(zh["errors.BUDGET_EXCEEDED.generic"]);
  });

  it("keeps the raw server sentence in details for unknown codes", () => {
    const localized = localizeApiError(apiError("mystery failure", 418, "TEAPOT"), t);
    expect(localized.code).toBe("UNKNOWN");
    expect(localized.message).toBe(zh["errors.UNKNOWN"]);
    expect(localized.details).toBe("mystery failure");
  });

  it("shows no details when the error carries no message", () => {
    expect(localizeApiError({}, t).details).toBeNull();
  });

  it("localizes with the English dictionary too", () => {
    const localized = localizeApiError(new TypeError("Failed to fetch"), tEn);
    expect(localized.message).toBe(en["errors.NETWORK"]);
    expect(localizeApiError(apiError("x", 401, "UNAUTHORIZED"), tEn).message).toBe(
      en["errors.UNAUTHORIZED"],
    );
  });
});

describe("apiErrorKey / apiErrorStatus", () => {
  it("returns the mapped key for a code", () => {
    expect(apiErrorKey("FORBIDDEN_ROLE")).toBe("errors.FORBIDDEN_ROLE");
    expect(apiErrorKey("NETWORK")).toBe("errors.NETWORK");
    expect(apiErrorKey("UNKNOWN")).toBe("errors.UNKNOWN");
  });

  it("returns the HTTP status or null", () => {
    expect(apiErrorStatus(apiError("x", 422, null))).toBe(422);
    expect(apiErrorStatus(new TypeError("Failed to fetch"))).toBeNull();
  });
});
