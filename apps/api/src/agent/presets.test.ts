import { skillTools } from "@epoch/agent/capabilities";
import type { Db } from "@epoch/db";
import { describe, expect, it } from "vitest";
import { TtlCache } from "../lib/cache";
import { researchCapabilities } from "./capabilities";
import { compactionPolicy, compression } from "./compression";
import { BUILTIN_MCP_SERVERS, BUILTIN_PRESETS } from "./presets";
import { createEpochTools } from "./tools";

it("resolves every built-in skill, group and tool without duplicate registrations", () => {
  const db = {} as Db;
  const tools = [...createEpochTools({ db, cache: new TtlCache() }), ...researchCapabilities(db)];
  const names = tools.map((t) => t.name);
  expect(new Set(names).size).toBe(names.length);
  for (const name of skillTools(BUILTIN_SKILLS.map((skill) => skill.id)))
    expect(names).toContain(name);
  for (const group of BUILTIN_MCP_SERVERS) {
    expect(new Set(group.tools).size).toBe(group.tools.length);
    for (const name of group.tools) expect(names).toContain(name);
  }
  for (const p of BUILTIN_PRESETS) {
    for (const id of p.skills) expect(BUILTIN_SKILLS.some((s) => s.id === id)).toBe(true);
    for (const name of p.tools) expect(names).toContain(name);
    for (const id of p.mcpServers) expect(BUILTIN_MCP_SERVERS.some((m) => m.id === id)).toBe(true);
  }
  const dragon = builtinPreset("dragon")!;
  const resolved = toolsForPreset(tools, dragon).map((t) => t.name);
  expect(resolved.sort()).toEqual([...dragon.tools, ...skillTools(dragon.skills)].sort());
  expect(toolsForPreset(tools, { ...dragon, skills: [] }).map((t) => t.name)).toEqual(dragon.tools);
});
it("bounds compression settings for small models", () => {
  expect(compression.safeParse({ triggerPercent: 99 }).success).toBe(false);
  expect(compactionPolicy({}, 8192)).toEqual({
    triggerPercent: 80,
    reserveTokens: 4096,
    keepRecentTokens: 2048,
  });
});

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
  it("unions shared skill and group requirements without granting opt-in tools", () => {
    const pool = [
      { name: "get_candles" },
      { name: "get_indicators" },
      { name: "team_review", optIn: true },
    ];
    const p = {
      tools: ["__none__"],
      skills: ["trend-following", "risk-control"],
      mcpServers: ["epoch-market"],
    };
    expect(toolsForPreset(pool, p)).toEqual(pool.slice(0, 2));
    expect(toolsForPreset(pool, { ...p, mcpServers: [], skills: ["risk-control"] })).toEqual(
      pool.slice(0, 1),
    );
    expect(toolsForPreset(pool, { ...p, mcpServers: [], skills: [] })).toEqual([]);
  });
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
    expect(wrapped).toMatchObject({
      defaultArgs: { market: "cn", limit: 60 },
      execute: tool.execute,
    });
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
