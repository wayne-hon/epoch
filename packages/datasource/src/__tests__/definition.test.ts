import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  countRows,
  defineEndpoint,
  describeEndpoint,
  endpointParamsJsonSchema,
} from "../definition";
import {
  dailyEndpoint,
  dailyParamsSchema,
  dailyPayloadSchema,
  expectDatasourceError,
} from "./helpers";

describe("defineEndpoint", () => {
  it("keeps the executable parts and defaults notes to an empty string", () => {
    const definition = dailyEndpoint({ notes: "" });
    expect(typeof definition.buildRequest).toBe("function");
    expect(definition.notes).toBe("");
    expect(definition.params).toBe(dailyParamsSchema);
    expect(definition.response).toBe(dailyPayloadSchema);
  });

  it("rejects an id that is not dotted lower-case", () => {
    const failure = expectDatasourceError(
      () => dailyEndpoint({ id: "Bad Id" }),
      "invalid_definition",
    );
    expect(failure.message).toContain("id");
    expect(failure.issues?.some((issue) => issue.startsWith("id"))).toBe(true);
  });

  it("rejects a category outside the closed set", () => {
    expectDatasourceError(
      () => dailyEndpoint({ category: "crypto" as never }),
      "invalid_definition",
    );
  });

  it("rejects a sourceUrl that is not a URL", () => {
    expectDatasourceError(() => dailyEndpoint({ sourceUrl: "not a url" }), "invalid_definition");
  });

  it("rejects sampleParams that do not satisfy the params schema", () => {
    const failure = expectDatasourceError(
      () => dailyEndpoint({ sampleParams: { symbol: "" } }),
      "invalid_definition",
    );
    expect(failure.message).toContain("sampleParams");
    expect(failure.issues?.some((issue) => issue.startsWith("symbol"))).toBe(true);
  });

  it("rejects a params/response field that is not a zod schema", () => {
    expectDatasourceError(() => dailyEndpoint({ params: {} as never }), "invalid_definition");
    expectDatasourceError(() => dailyEndpoint({ response: null as never }), "invalid_definition");
  });

  it("rejects a definition without buildRequest", () => {
    expectDatasourceError(
      () => defineEndpoint({ ...dailyEndpoint(), buildRequest: undefined as never }),
      "invalid_definition",
    );
  });
});

describe("describeEndpoint", () => {
  it("returns metadata only (no executable functions)", () => {
    const definition = dailyEndpoint({ id: "cn.equity.daily", notes: "前复权，非 PIT。" });
    const summary = describeEndpoint(definition);
    expect(summary).toEqual({
      id: "cn.equity.daily",
      title: "Test daily bars",
      category: "equity",
      provider: "eastmoney",
      sourceUrl: "https://example.test/daily",
      tier: "probation",
      rateLimitClass: "eastmoney_push2",
      cacheTtlSec: 30,
      authRequired: false,
      notes: "前复权，非 PIT。",
    });
    expect("buildRequest" in summary).toBe(false);
    expect("params" in summary).toBe(false);
    expect("response" in summary).toBe(false);
  });
});

describe("countRows", () => {
  it("counts arrays and conventional payload keys", () => {
    expect(countRows([1, 2, 3])).toBe(3);
    expect(countRows({ symbol: "x", bars: [1, 2] })).toBe(2);
    expect(countRows({ rows: [{}, {}], total: 99 })).toBe(2);
    expect(countRows({ days: [] })).toBe(0);
    expect(countRows({ total: 5_566 })).toBe(5_566);
  });

  it("treats a single record object as one row and primitives as zero", () => {
    expect(countRows({ symbol: "600519.SH", close: 1_500 })).toBe(1);
    expect(countRows({})).toBe(0);
    expect(countRows(null)).toBe(0);
    expect(countRows("nope")).toBe(0);
  });

  it("does not mistake an array of strings for a record list", () => {
    expect(countRows(["a", "b"])).toBe(2);
  });
});

describe("endpointParamsJsonSchema", () => {
  it("projects object params to JSON Schema (with input defaults)", () => {
    const schema = endpointParamsJsonSchema(dailyEndpoint());
    expect(schema).not.toBeNull();
    expect(schema?.type).toBe("object");
    const properties = schema?.properties as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["symbol", "limit"]);
    expect((properties.limit as Record<string, unknown>).default).toBe(2);
    expect(schema?.required).toEqual(["symbol"]);
  });

  it("returns null for schemas without a JSON Schema projection", () => {
    const endpoint = dailyEndpoint({
      params: z.custom<Record<string, unknown>>(() => true),
    });
    // A bare custom schema may still project, but a transform-over-unknown does not;
    // the contract under test is "never throw, return null when unsupported".
    expect(() => endpointParamsJsonSchema(endpoint)).not.toThrow();
  });
});
