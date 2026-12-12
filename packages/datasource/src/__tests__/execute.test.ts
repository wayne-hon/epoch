import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_TIMEOUT_MS, executeEndpoint } from "../execute";
import type { FetchLike, FetchResponseLike } from "../transport";
import {
  dailyEndpoint,
  expectDatasourceError,
  fakeClock,
  jsonResponse,
  SAMPLE_DAILY_PAYLOAD,
} from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("executeEndpoint", () => {
  it("builds the request from validated params and returns the normalised payload", async () => {
    const clock = fakeClock(0);
    const seen: Array<{ url: string; method?: string; headers?: Record<string, string> }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push({ url, method: init?.method, headers: init?.headers });
      clock.advance(42);
      return jsonResponse(SAMPLE_DAILY_PAYLOAD);
    };

    const execution = await executeEndpoint(
      dailyEndpoint(),
      { symbol: "600519.SH" },
      { fetchImpl, now: clock.now },
    );

    expect(execution.data).toEqual(SAMPLE_DAILY_PAYLOAD);
    expect(execution.httpStatus).toBe(200);
    expect(execution.latencyMs).toBe(42);
    // `limit` is a schema default, so it must reach buildRequest as 2.
    expect(seen).toEqual([
      {
        url: "https://example.test/daily?symbol=600519.SH&limit=2",
        method: "GET",
        headers: undefined,
      },
    ]);
  });

  it("forwards custom request headers", async () => {
    let captured: Record<string, string> | undefined;
    const endpoint = dailyEndpoint({
      buildRequest: () => ({
        url: "https://example.test/daily",
        headers: { Referer: "https://example.test/" },
      }),
    });
    const fetchImpl: FetchLike = async (_url, init) => {
      captured = init?.headers;
      return jsonResponse(SAMPLE_DAILY_PAYLOAD);
    };

    await executeEndpoint(endpoint, { symbol: "600519.SH" }, { fetchImpl });
    expect(captured).toEqual({ Referer: "https://example.test/" });
  });

  it("rejects invalid params before touching the transport", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return jsonResponse(SAMPLE_DAILY_PAYLOAD);
    };

    const failure = await executeEndpoint(dailyEndpoint(), { symbol: "" }, { fetchImpl }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { code: string }).code).toBe("invalid_params");
    expect(
      (failure as { issues?: string[] }).issues?.some((issue) => issue.startsWith("symbol")),
    ).toBe(true);
    expect(calls).toBe(0);
  });

  it("surfaces a non-2xx response as http_error with the status", async () => {
    const failure = await executeEndpoint(
      dailyEndpoint(),
      { symbol: "600519.SH" },
      { fetchImpl: async () => jsonResponse({}, { status: 503 }) },
    ).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("http_error");
    expect((failure as { httpStatus?: number }).httpStatus).toBe(503);
  });

  it("surfaces schema drift as schema_error (keeping the HTTP status)", async () => {
    const failure = await executeEndpoint(
      dailyEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () =>
          jsonResponse({ symbol: "600519.SH", bars: [{ date: "2026-12-01" }] }),
      },
    ).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("schema_error");
    expect((failure as { httpStatus?: number }).httpStatus).toBe(200);
    expect(
      (failure as { issues?: string[] }).issues?.some((issue) => issue.startsWith("bars.0")),
    ).toBe(true);
  });

  it("surfaces a normalisation failure as decode_error", async () => {
    const endpoint = dailyEndpoint({
      parse: () => {
        throw new Error("unexpected vendor envelope");
      },
    });
    const failure = await executeEndpoint(
      endpoint,
      { symbol: "600519.SH" },
      { fetchImpl: async () => jsonResponse({ anything: true }) },
    ).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("decode_error");
  });

  it("surfaces a transport failure as network_error", async () => {
    const failure = await executeEndpoint(
      dailyEndpoint(),
      { symbol: "600519.SH" },
      {
        fetchImpl: async () => {
          throw new Error("ECONNRESET");
        },
      },
    ).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("network_error");
    expect((failure as Error).message).toContain("ECONNRESET");
  });

  it("times out a hanging transport", async () => {
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise<FetchResponseLike>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted by deadline")));
      });

    const failure = await executeEndpoint(
      dailyEndpoint(),
      { symbol: "600519.SH" },
      { fetchImpl, timeoutMs: 10 },
    ).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("timeout");
  });

  it("honours caller cancellation as aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.signal?.aborted) throw new Error("aborted before send");
      return jsonResponse(SAMPLE_DAILY_PAYLOAD);
    };

    const failure = await executeEndpoint(
      dailyEndpoint(),
      { symbol: "600519.SH" },
      { fetchImpl, signal: controller.signal },
    ).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe("aborted");
  });

  it("reads non-JSON bodies through a custom reader", async () => {
    const endpoint = dailyEndpoint({
      read: async (response) => ({ bytes: (await response.arrayBuffer?.())?.byteLength ?? 0 }),
      parse: (raw) => raw,
      response: z.object({ bytes: z.number().positive() }),
    });
    const response: FetchResponseLike = {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({}),
      text: async () => "not-json",
      arrayBuffer: async () => new ArrayBuffer(4),
    };
    const execution = await executeEndpoint(
      endpoint,
      { symbol: "600519.SH" },
      { fetchImpl: async () => response },
    );
    expect(execution.data).toEqual({ bytes: 4 });
  });

  it("fails clearly when no transport exists at all", async () => {
    vi.stubGlobal("fetch", undefined);
    const failure = await executeEndpoint(dailyEndpoint(), { symbol: "600519.SH" }, {}).catch(
      (error: unknown) => error,
    );
    expect((failure as { code: string }).code).toBe("no_transport");
    expect((failure as Error).message).toContain("fetchImpl");
  });

  it("exposes the documented default timeout", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(20_000);
  });

  it("expectDatasourceError helper works for sync definitions", () => {
    const failure = expectDatasourceError(
      () => dailyEndpoint({ id: "bad id" }),
      "invalid_definition",
    );
    expect(failure.code).toBe("invalid_definition");
  });
});
