/**
 * Minimal transport contract for the datasource layer.
 *
 * Deliberately narrower than the DOM `fetch` and `Response` types: this
 * package has no DOM lib (it also runs in CLI/ingest scripts) and tests inject
 * fakes. A global `fetch` satisfies it structurally at runtime; `executeEndpoint`
 * casts once, in one place.
 */
export interface FetchResponseLike {
  readonly body?: ReadableStream<Uint8Array> | null;
  readonly prefixOnly?: boolean;
  readonly url?: string;
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  /** Request body (form-encoded string for the POST endpoints in this package). */
  body?: string;
  signal?: AbortSignal;
  redirect?: "error";
}

export type FetchLike = (url: string, init?: FetchInit) => Promise<FetchResponseLike>;
