import { describe, expect, it } from "vitest";
import { findTool, MCP_ACTION_COUNT, MCP_EFFECTS, MCP_TOOLS } from "./catalog";

/**
 * Catalog contract: the action list is the product surface for external AI, so
 * these tests pin its size, its side-effect honesty and the fact that the
 * advertised JSON Schema and the enforced validator are the same object.
 */

/** The initial scope agreed for the MCP surface (docs/subsystems/mcp.md). */
const EXPECTED_ACTIONS = [
  "get_quotes",
  "get_index_quotes",
  "get_candles",
  "get_instrument_profile",
  "get_intraday",
  "get_minute_bars",
  "get_depth",
  "get_market_overview",
  "get_market_boards",
  "get_market_pools",
  "get_market_sectors",
  "screen_stocks",
  "research_validate",
  "run_backtest",
];

describe("MCP action catalog", () => {
  it("exposes the curated 14-action scope (hard cap 15)", () => {
    expect(MCP_ACTION_COUNT).toBe(14);
    expect(MCP_TOOLS.length).toBeLessThanOrEqual(15);
    expect(MCP_TOOLS.map((tool) => tool.name).sort()).toEqual([...EXPECTED_ACTIONS].sort());
    // Names are the wire contract: duplicates would silently shadow one tool.
    expect(new Set(MCP_TOOLS.map((tool) => tool.name)).size).toBe(MCP_TOOLS.length);
    for (const name of EXPECTED_ACTIONS) expect(findTool(name)).toBeDefined();
    expect(findTool("backtest")).toBeUndefined();
  });

  it("gives every action an AI-readable description and a closed object schema", () => {
    for (const tool of MCP_TOOLS) {
      expect(tool.description.length, tool.name).toBeGreaterThan(80);
      expect(tool.description, tool.name).toMatch(/Returns/);
      expect(tool.inputSchema, tool.name).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      // The field is already specified to hold a schema; a $schema marker only
      // confuses clients that pin a draft.
      expect(tool.inputSchema, tool.name).not.toHaveProperty("$schema");
      expect(tool.effects.length, tool.name).toBeGreaterThan(0);
      expect(new Set(tool.effects).size, tool.name).toBe(tool.effects.length);
    }
  });

  it("orders effects canonically so tools/list is byte-stable", () => {
    for (const tool of MCP_TOOLS) {
      expect([...tool.effects], tool.name).toEqual(
        MCP_EFFECTS.filter((effect) => tool.effects.includes(effect)),
      );
    }
  });

  it("tags side effects honestly (write only where a record is persisted)", () => {
    const writers = MCP_TOOLS.filter((tool) => tool.effects.includes("write")).map(
      (tool) => tool.name,
    );
    expect(writers).toEqual(["research_validate"]);

    expect(findTool("get_quotes")?.effects).toEqual(["read", "external"]);
    expect(findTool("get_candles")?.effects).toEqual(["read"]);
    expect(findTool("get_market_boards")?.effects).toEqual(["read"]);
    expect(findTool("run_backtest")?.effects).toEqual(["read", "code"]);
    expect(findTool("research_validate")?.effects).toEqual(["read", "write"]);

    // No action moves money, so `funds` must not be advertised anywhere: it
    // would make every write look like a trading operation.
    expect(MCP_TOOLS.some((tool) => tool.effects.includes("funds"))).toBe(false);
  });

  it("validates arguments with exactly the schema it advertises", () => {
    const quotes = findTool("get_quotes");
    expect(quotes).toBeDefined();
    if (!quotes) return;
    expect(quotes.schema.safeParse({ symbols: ["600519.SH"] }).success).toBe(true);
    expect(quotes.schema.safeParse({ symbols: [] }).success).toBe(false);
    expect(
      quotes.schema.safeParse({ symbols: Array.from({ length: 21 }, () => "600519.SH") }).success,
    ).toBe(false);
    expect(quotes.schema.safeParse({ symbols: ["600519.XX"] }).success).toBe(false);

    const candles = findTool("get_candles");
    expect(candles?.schema.safeParse({ symbol: "600519.SH" }).success).toBe(true);
    expect(candles?.schema.safeParse({ symbol: "600519.SH", limit: 0 }).success).toBe(false);
    expect(candles?.schema.safeParse({ symbol: "600519.SH", interval: "2d" }).success).toBe(false);

    // Cross-field rules follow the REST contracts (detail needs a sector token;
    // fast/slow are ordered). They are enforced by the validator even though a
    // JSON Schema cannot express them.
    const sectors = findTool("get_market_sectors");
    expect(sectors?.schema.safeParse({ level: "detail" }).success).toBe(false);
    expect(sectors?.schema.safeParse({ level: "primary", sector: "BK0477" }).success).toBe(false);
    expect(sectors?.schema.safeParse({ level: "detail", sector: "BK0477" }).success).toBe(true);

    const backtest = findTool("run_backtest");
    expect(backtest?.schema.safeParse({ symbol: "600519.SH" }).success).toBe(true);
    expect(
      backtest?.schema.safeParse({ symbol: "600519.SH", strategy: { fast: 50, slow: 20 } }).success,
    ).toBe(false);

    const validate = findTool("research_validate");
    expect(validate?.schema.safeParse({ experimentId: "not-a-uuid" }).success).toBe(false);
    expect(
      validate?.schema.safeParse({ experimentId: "00000000-0000-4000-8000-000000000000" }).success,
    ).toBe(true);
  });
});
