import { describe, expect, it } from "vitest";
import {
  applyToolDefaults,
  BUILTIN_SKILLS,
  builtinPreset,
  skillPromptFor,
  toolsForPreset,
} from "./presets";

describe("builtinPreset", () => {
  it("falls back to standard for empty/unknown ids", () => {
    expect(builtinPreset(null)?.id).toBe("standard");
    // Unknown ids are not built-ins: resolveAgentPreset falls back after a DB lookup.
    expect(builtinPreset("does-not-exist")).toBeNull();
  });

  it("exposes the four built-in modes", () => {
    expect(["standard", "ptc", "minimal", "creative"].map((id) => builtinPreset(id)?.name)).toEqual(
      ["标准模式", "PTC 模式", "极简模式", "创造模式"],
    );
  });
});

describe("toolsForPreset", () => {
  const tools = [{ name: "a" }, { name: "b" }, { name: "c" }];

  it("returns every tool for an empty allowlist", () => {
    expect(toolsForPreset(tools, { tools: [], mcpServers: [] })).toHaveLength(3);
  });

  it("keeps only the allowlisted tools", () => {
    expect(
      toolsForPreset(tools, { tools: ["a", "c"], mcpServers: [] }).map((tool) => tool.name),
    ).toEqual(["a", "c"]);
  });

  it("unions the selected MCP server tools into the allowlist", () => {
    const withMarket = toolsForPreset(tools, { tools: [], mcpServers: ["epoch-market"] });
    expect(withMarket).toHaveLength(3);
    const restricted = toolsForPreset([{ name: "get_candles" }, { name: "a" }], {
      tools: ["a"],
      mcpServers: ["epoch-market"],
    });
    expect(restricted.map((tool) => tool.name)).toEqual(["get_candles", "a"]);
  });
});

describe("applyToolDefaults", () => {
  it("fills missing arguments from the preset defaults (model wins)", async () => {
    const tool = {
      name: "get_candles",
      execute: async (input: Record<string, unknown>) => ({ input }),
    };
    const [wrapped] = applyToolDefaults([tool], { get_candles: { market: "cn", limit: 60 } });
    await expect(
      (wrapped as unknown as { execute: (input: unknown) => Promise<{ input: unknown }> }).execute({
        market: "us",
      }),
    ).resolves.toEqual({ input: { market: "us", limit: 60 } });
  });

  it("leaves tools without defaults untouched", () => {
    const tool = { name: "get_indicators", execute: () => ({}) };
    expect(applyToolDefaults([tool], {})[0]).toBe(tool);
  });
});

describe("skillPromptFor", () => {
  it("returns an empty string when no skill is enabled", () => {
    expect(skillPromptFor({ skills: [] })).toBe("");
  });

  it("injects the selected SKILL prompts with headings", () => {
    const prompt = skillPromptFor({ skills: [BUILTIN_SKILLS[0]?.id ?? "", "risk-control"] });
    expect(prompt).toContain("## 启用的 SKILL");
    expect(prompt).toContain(BUILTIN_SKILLS[0]?.name ?? "");
  });
});
