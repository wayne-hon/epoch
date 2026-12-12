import { describe, expect, it } from "vitest";
import {
  fetchModelCatalog,
  ModelCatalogError,
  normalizeBaseUrl,
  parseGeminiModels,
  parseModelIds,
} from "./model-catalog";

describe("normalizeBaseUrl", () => {
  it("strips a trailing slash and keeps the path", () => {
    expect(normalizeBaseUrl("https://gw.example.com/v1/")).toBe("https://gw.example.com/v1");
    expect(normalizeBaseUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1");
  });

  it("rejects non-http schemes and malformed URLs", () => {
    expect(() => normalizeBaseUrl("ftp://gw.example.com")).toThrow(ModelCatalogError);
    expect(() => normalizeBaseUrl("not a url")).toThrow(ModelCatalogError);
  });

  it("blocks private hosts by default", () => {
    expect(() => normalizeBaseUrl("http://127.0.0.1:11434/v1")).toThrow(ModelCatalogError);
    expect(() => normalizeBaseUrl("http://192.168.1.5/v1")).toThrow(ModelCatalogError);
  });
});

describe("parseModelIds", () => {
  it("reads OpenAI-compatible payloads and de-duplicates", () => {
    expect(
      parseModelIds({
        object: "list",
        data: [{ id: "gpt-4.1-mini" }, { id: "deepseek-chat" }, { id: "deepseek-chat" }],
      }),
    ).toEqual(["deepseek-chat", "gpt-4.1-mini"]);
    expect(parseModelIds({ data: [] })).toEqual([]);
    expect(parseModelIds(null)).toEqual([]);
  });
});

describe("parseGeminiModels", () => {
  it("strips the models/ prefix", () => {
    expect(
      parseGeminiModels({
        models: [{ name: "models/gemini-2.0-pro" }, { name: "models/gemini-1.5-flash" }],
      }),
    ).toEqual(["gemini-1.5-flash", "gemini-2.0-pro"]);
    expect(parseGeminiModels(null)).toEqual([]);
  });
});

describe("fetchModelCatalog", () => {
  it("uses bearer auth for OpenAI-compatible providers", async () => {
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://gw.example.com/v1/models");
      expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer sk-test");
      return new Response(JSON.stringify({ data: [{ id: "model-a" }] }), { status: 200 });
    }) as typeof fetch;
    await expect(
      fetchModelCatalog({ baseUrl: "https://gw.example.com/v1", apiKey: "sk-test" }, fetchImpl),
    ).resolves.toEqual(["model-a"]);
  });

  it("uses x-api-key for Anthropic and key query for Gemini", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({ data: [{ id: "claude-x" }] }), { status: 200 });
    }) as typeof fetch;
    await fetchModelCatalog(
      { baseUrl: "https://api.anthropic.com/v1", apiKey: "ant", protocol: "anthropic" },
      fetchImpl,
    );
    const gemini = (async (input: string | URL) => {
      expect(String(input)).toContain("key=g-key");
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-pro" }] }), {
        status: 200,
      });
    }) as typeof fetch;
    await expect(
      fetchModelCatalog(
        {
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiKey: "g-key",
          protocol: "gemini",
        },
        gemini,
      ),
    ).resolves.toEqual(["gemini-pro"]);
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/models");
    expect(calls[0]?.headers["x-api-key"]).toBe("ant");
    expect(calls[0]?.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("maps upstream and transport failures to catalog errors", async () => {
    const failure = (async () => new Response("nope", { status: 401 })) as typeof fetch;
    await expect(
      fetchModelCatalog({ baseUrl: "https://gw.example.com/v1", apiKey: "k" }, failure),
    ).rejects.toMatchObject({ code: "upstream_401" });
    const network = (async () => Promise.reject(new Error("boom"))) as typeof fetch;
    await expect(
      fetchModelCatalog({ baseUrl: "https://gw.example.com/v1", apiKey: "k" }, network),
    ).rejects.toMatchObject({ code: "network_error" });
  });
});
