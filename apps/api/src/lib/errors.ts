/**
 * Typed, transport-agnostic application error. The HTTP layer maps it to a JSON
 * envelope and the `code` is part of the public API contract.
 *
 * `message` is the English source/fallback text; the language is a request
 * concern, so `app.onError` translates it by `code` (see `lib/messages.ts`).
 * Throwing code stays locale-agnostic on purpose.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new HttpError(400, "BAD_REQUEST", message, details);

export const unauthorized = (message = "Sign in to continue") =>
  new HttpError(401, "UNAUTHORIZED", message);

export const forbidden = (message = "You do not have access to this resource") =>
  new HttpError(403, "FORBIDDEN", message);

export const notFound = (message: string) => new HttpError(404, "NOT_FOUND", message);

export const unprocessable = (message: string, details?: unknown) =>
  new HttpError(422, "UNPROCESSABLE_ENTITY", message, details);
