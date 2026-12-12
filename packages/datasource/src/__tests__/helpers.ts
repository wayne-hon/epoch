import { expect } from "vitest";
import { z } from "zod";
import {
  defineEndpoint,
  type EndpointDefinition,
  type EndpointDefinitionInput,
} from "../definition";
import { DatasourceError, type DatasourceErrorCode } from "../errors";
import type { ProbeResult, ProbeStatus } from "../probe";
import type { FetchLike, FetchResponseLike } from "../transport";

/** Normalised payload shared by the probe/client/execute fixtures. */
export const dailyPayloadSchema = z.object({
  symbol: z.string(),
  bars: z.array(z.object({ date: z.string(), close: z.number() })),
});
export type DailyPayload = z.infer<typeof dailyPayloadSchema>;

export const dailyParamsSchema = z.object({
  symbol: z.string().min(1),
  limit: z.number().int().min(1).default(2),
});

export const SAMPLE_DAILY_PAYLOAD: DailyPayload = {
  symbol: "600519.SH",
  bars: [
    { date: "2026-12-01", close: 1_500.1 },
    { date: "2026-12-02", close: 1_510.2 },
  ],
};

/**
 * A fully valid endpoint: JSON body, identity parse, response schema over the
 * normalised payload. Individual tests override id/category/tier/parse/etc.
 */
export function dailyEndpoint(
  overrides: Partial<EndpointDefinitionInput> = {},
): EndpointDefinition {
  return defineEndpoint({
    id: "test.equity.daily",
    title: "Test daily bars",
    category: "equity",
    provider: "eastmoney",
    sourceUrl: "https://example.test/daily",
    params: dailyParamsSchema,
    sampleParams: { symbol: "600519.SH" },
    response: dailyPayloadSchema,
    rateLimitClass: "eastmoney_push2",
    cacheTtlSec: 30,
    authRequired: false,
    tier: "probation",
    notes: "Test fixture; not a real source.",
    buildRequest: (params) => ({
      url: `https://example.test/daily?symbol=${encodeURIComponent(String(params.symbol))}&limit=${String(params.limit ?? "")}`,
    }),
    ...overrides,
  });
}

/** Build a minimal `Response`-like object without touching the network. */
export function jsonResponse(
  payload: unknown,
  options: { status?: number; headers?: Record<string, string> } = {},
): FetchResponseLike {
  const status = options.status ?? 200;
  const headerMap = new Map(
    Object.entries(options.headers ?? { "content-type": "application/json" }).map(
      ([name, value]) => [name.toLowerCase(), value],
    ),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headerMap.get(name.toLowerCase()) ?? null },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

/** Mutable fake clock, advanced explicitly by test transports. */
export interface FakeClock {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
}

export function fakeClock(start = 0): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    set: (ms) => {
      current = ms;
    },
  };
}

/** Fetch stub that records calls and returns one fixed response. */
export function stubFetch(
  respond: (url: string) => FetchResponseLike | Promise<FetchResponseLike>,
): { fetchImpl: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    return respond(url);
  };
  return { fetchImpl, calls };
}

export function probeSample(
  id: string,
  status: ProbeStatus,
  latencyMs: number,
  overrides: Partial<ProbeResult> = {},
): ProbeResult {
  return {
    id,
    status,
    latencyMs,
    httpStatus: status === "failed" ? 500 : 200,
    schemaOk: status !== "failed",
    rows: status === "failed" ? 0 : 1,
    checkedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

/** Assert a DatasourceError with a specific code and return it for inspection. */
export function expectDatasourceError(
  action: () => unknown,
  code: DatasourceErrorCode,
): DatasourceError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(DatasourceError);
    const failure = error as DatasourceError;
    expect(failure.code).toBe(code);
    return failure;
  }
  throw new Error(`Expected a DatasourceError with code "${code}", but nothing was thrown.`);
}
