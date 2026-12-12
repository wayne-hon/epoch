import type { AppType } from "@epoch/api";
import { hc } from "hono/client";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/**
 * End-to-end typed RPC client.
 *
 * `AppType` is *imported as a type only*, so none of the API's server
 * dependencies (Postgres, PGlite, Better Auth) ever reach the browser bundle.
 */
export const client = hc<AppType>(API_URL, {
  fetch: (input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, { ...init, credentials: "include" }),
});

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

interface JsonResponse {
  status: number;
  json(): Promise<unknown>;
}

/**
 * Converts an API error response into a thrown `ApiClientError`.
 *
 * Call sites narrow on `response.ok` first, which keeps the success payload
 * fully typed through Hono's `ClientResponse` union.
 */
export async function apiError(response: JsonResponse): Promise<ApiClientError> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  return new ApiClientError(
    body?.error?.message ?? `Request failed with status ${response.status}`,
    response.status,
    body?.error?.code ?? "REQUEST_FAILED",
  );
}

/**
 * Fetch a JSON endpoint and turn non-2xx responses into an `ApiClientError`.
 *
 * Every hand-written fetch wrapper used to repeat this pair (`fetch` → `ok` →
 * `apiError`); one helper keeps the error surface identical across pages.
 */
export async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw await apiError(response);
  return (await response.json()) as T;
}
