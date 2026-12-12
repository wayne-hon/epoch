import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  localeFromAcceptLanguage,
  negotiateLocale,
  normalizeLocale,
  resolveLocale,
} from "../i18n";
import { interpolate, localizeErrorMessage, NOTE_MESSAGES, t } from "../messages";
import {
  localizeOpenApiDocument,
  OPENAPI_ZH,
  type OpenApiText,
  openApiTagObjects,
} from "../openapi-messages";

describe("locale negotiation", () => {
  it("normalizes language tags and rejects unsupported ones", () => {
    expect(normalizeLocale("zh")).toBe("zh");
    expect(normalizeLocale("zh-CN")).toBe("zh");
    expect(normalizeLocale("ZH_hant")).toBe("zh");
    expect(normalizeLocale("en")).toBe("en");
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("ja-JP")).toBeNull();
    expect(normalizeLocale("")).toBeNull();
    expect(normalizeLocale(undefined)).toBeNull();
  });

  it("orders Accept-Language ranges by quality, not raw position", () => {
    expect(localeFromAcceptLanguage("en-US,en;q=0.9,zh;q=0.8")).toBe("en");
    expect(localeFromAcceptLanguage("zh;q=0.7,en;q=0.9")).toBe("en");
    expect(localeFromAcceptLanguage("fr-FR,zh-CN;q=0.5")).toBe("zh");
    expect(localeFromAcceptLanguage("*")).toBeNull();
    expect(localeFromAcceptLanguage("en;q=0")).toBeNull();
    expect(localeFromAcceptLanguage(undefined)).toBeNull();
  });

  it("resolves the six priority combinations", () => {
    // ?lang wins over cookie and header.
    expect(negotiateLocale({ query: "zh", cookie: "en", acceptLanguage: "en-US,en;q=0.9" })).toBe(
      "zh",
    );
    expect(negotiateLocale({ query: "en", cookie: "zh", acceptLanguage: "zh-CN,zh;q=0.9" })).toBe(
      "en",
    );
    // Cookie wins over the header when the query string is absent.
    expect(negotiateLocale({ cookie: "zh", acceptLanguage: "en-US,en;q=0.9" })).toBe("zh");
    expect(negotiateLocale({ cookie: "en", acceptLanguage: "zh-CN,zh;q=0.9" })).toBe("en");
    // Header is used when neither the query nor the cookie says anything.
    expect(negotiateLocale({ acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8" })).toBe("zh");
    // Nothing at all → the documented default.
    expect(negotiateLocale({})).toBe(DEFAULT_LOCALE);
    expect(DEFAULT_LOCALE).toBe("zh");
  });

  it("falls through an invalid ?lang instead of failing the request", () => {
    expect(negotiateLocale({ query: "pl", cookie: "en" })).toBe("en");
    expect(negotiateLocale({ query: "", acceptLanguage: "zh-CN" })).toBe("zh");
  });

  it("exposes resolveLocale with the same contract", () => {
    // The HTTP-level behaviour is covered in api-i18n.test.ts; this only checks
    // the function is exported with the documented signature.
    expect(typeof resolveLocale).toBe("function");
  });
});

describe("error messages", () => {
  it("localizes a known code in both languages", () => {
    expect(
      localizeErrorMessage({ code: "NOT_FOUND", locale: "zh", fallback: "missing" }),
    ).toContain("请求的资源不存在");
    expect(
      localizeErrorMessage({ code: "NOT_FOUND", locale: "en", fallback: "missing" }),
    ).toContain("The requested resource was not found");
    expect(
      localizeErrorMessage({ code: "VALIDATION_ERROR", locale: "zh", fallback: "fallback" }),
    ).toBe("请求校验失败。");
    expect(
      localizeErrorMessage({ code: "VALIDATION_ERROR", locale: "en", fallback: "fallback" }),
    ).toBe("Request validation failed.");
    expect(
      localizeErrorMessage({
        code: "UNPROCESSABLE_ENTITY",
        locale: "zh",
        fallback: "never demotes",
      }),
    ).toContain("never demotes");
    expect(
      localizeErrorMessage({ code: "UNSUPPORTED_MARKET", locale: "en", fallback: "fallback" }),
    ).toContain("not supported");
  });

  it("interpolates details such as the remaining budget", () => {
    const message = localizeErrorMessage({
      code: "BUDGET_EXCEEDED",
      locale: "zh",
      fallback: "Token budget exhausted",
      details: { limit: 100, used: 100, remaining: 0, requested: 1 },
    });
    expect(message).toContain("已使用 100/100");
    expect(message).toContain("剩余 0");
    expect(message).toContain("AGENT_TOKEN_BUDGET");

    const english = localizeErrorMessage({
      code: "BUDGET_EXCEEDED",
      locale: "en",
      fallback: "Token budget exhausted",
      details: { limit: 100, used: 100, remaining: 0, requested: 1 },
    });
    expect(english).toContain("100 of 100");
    expect(english).toContain("remaining 0");
  });

  it("interpolates role details and preserves dynamic detail for known codes", () => {
    expect(
      localizeErrorMessage({
        code: "FORBIDDEN_ROLE",
        locale: "zh",
        fallback: "role",
        details: { required: "approver", actual: "viewer" },
      }),
    ).toBe('该操作需要 "approver" 或更高角色；当前用户角色为 "viewer"。');

    expect(
      localizeErrorMessage({
        code: "NOT_FOUND",
        locale: "zh",
        fallback: 'Unknown instrument "NOPE"',
      }),
    ).toBe('请求的资源不存在：Unknown instrument "NOPE"');
  });

  it("falls back to the call-site message for unknown codes", () => {
    expect(
      localizeErrorMessage({
        code: "SOMETHING_WE_DID_NOT_TRANSLATE",
        locale: "zh",
        fallback: "Original English message",
      }),
    ).toBe("Original English message");
    expect(
      localizeErrorMessage({
        code: "SOMETHING_WE_DID_NOT_TRANSLATE",
        locale: "en",
        fallback: "raw",
      }),
    ).toBe("raw");
  });

  it("falls back instead of shipping a half-rendered message", () => {
    expect(interpolate("used {used}/{limit} of {missing}", { used: 1, limit: 2 })).toBeNull();
    expect(interpolate("used {used}/{limit}", { used: 1, limit: 2 })).toBe("used 1/2");
    expect(
      localizeErrorMessage({
        code: "BUDGET_EXCEEDED",
        locale: "zh",
        fallback: "Token budget exhausted",
      }),
    ).toBe("Token budget exhausted");
    // KILL SWITCH keeps the caller's Chinese reason verbatim (the guard composes it).
    expect(
      localizeErrorMessage({
        code: "KILL_SWITCH_ACTIVE",
        locale: "zh",
        fallback: "KILL SWITCH 已冻结，paper 写入被拒绝：manual drawdown review",
      }),
    ).toContain("manual drawdown review");
  });
});

describe("note messages", () => {
  const CJK = /[\u4e00-\u9fff]/;

  it("renders one semantic key in both languages", () => {
    expect(t("zh", "analytics.attribution.note")).toContain("近似 Brinson");
    expect(t("en", "analytics.attribution.note")).toContain("Approximate Brinson");
    expect(t("en", "analytics.attribution.note")).not.toMatch(CJK);
    expect(t("zh", "validation.asof.noSnapshot", { asOf: "2025-02-28" })).toContain(
      "无 2025-02-28 的 as-of 快照",
    );
    expect(t("en", "validation.asof.noSnapshot", { asOf: "2025-02-28" })).toContain(
      "No as-of snapshot for 2025-02-28",
    );
  });

  it("interpolates {param} placeholders and leaves none behind", () => {
    const params = { accountId: "acct-1", observations: 3, min: 20 };
    const zh = t("zh", "analytics.attribution.shortNav", params);
    expect(zh).toContain("acct-1");
    expect(zh).toContain("3 个日净值观测（< 20）");
    expect(zh).not.toMatch(/\{[a-zA-Z0-9_]+\}/);

    const en = t("en", "analytics.attribution.shortNav", params);
    expect(en).toContain("acct-1");
    expect(en).toContain("3 daily NAV observations (< 20)");
    expect(en).not.toMatch(/\{[a-zA-Z0-9_]+\}/);
  });

  it("keeps the zh and en placeholder sets identical, with both languages present", () => {
    const placeholders = (template: string): string[] =>
      [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
        .map((match) => match[1] ?? "")
        .filter((name) => name.length > 0)
        .sort();
    const keys = Object.keys(NOTE_MESSAGES);
    // Guard the catalog against accidental truncation: the count is documented.
    expect(keys.length).toBeGreaterThanOrEqual(40);
    for (const [key, template] of Object.entries(NOTE_MESSAGES)) {
      expect(placeholders(template.zh), key).toEqual(placeholders(template.en));
      expect(template.zh.trim().length, key).toBeGreaterThan(0);
      expect(template.en.trim().length, key).toBeGreaterThan(0);
    }
  });

  it("falls back to the English source instead of a half-rendered note", () => {
    expect(t("zh", "analytics.attribution.shortNav", {})).toBe(
      NOTE_MESSAGES["analytics.attribution.shortNav"].en,
    );
  });
});

describe("OpenAPI localization", () => {
  const document = {
    openapi: "3.1.0",
    info: {
      title: "Epoch API",
      version: "test",
      description: "English description",
      license: { name: "MIT" },
    },
    tags: [
      { name: "market", description: "English market tag" },
      { name: "custom", description: "Stays English" },
    ],
    paths: {
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Liveness and dependency health",
          description: "Health description",
        },
      },
      "/custom": {
        get: { operationId: "notTranslated", summary: "Stays English" },
      },
    },
  };

  it("rewrites info, tags and operations for zh only", () => {
    const localized = localizeOpenApiDocument(document, "zh");
    expect(localized.info.title).toBe(OPENAPI_ZH.title);
    expect(localized.info.description).toBe(OPENAPI_ZH.description);
    expect(localized.info.license).toEqual({ name: "MIT" });
    expect(localized.tags?.[0]?.description).toBe(OPENAPI_ZH.tags.market);
    expect(localized.tags?.[1]?.description).toBe("Stays English");
    expect(localized.paths["/health"]?.get?.summary).toBe("存活状态与依赖健康检查");
    // No overlay entry → the original English operation is kept.
    expect(localized.paths["/custom"]?.get?.summary).toBe("Stays English");
    // The source document is not mutated.
    expect(document.paths["/health"]?.get?.summary).toBe("Liveness and dependency health");
  });

  it("leaves English documents untouched", () => {
    expect(localizeOpenApiDocument(document, "en")).toBe(document);
  });

  it("falls back per entry when an overlay is missing", () => {
    const partial: OpenApiText = {
      ...OPENAPI_ZH,
      operations: {},
      tags: {},
    };
    const localized = localizeOpenApiDocument(document, "zh", partial);
    expect(localized.paths["/health"]?.get?.summary).toBe("Liveness and dependency health");
    expect(localized.tags?.[0]?.description).toBe("English market tag");
    // The info block always follows the requested locale's copy.
    expect(localized.info.title).toBe(OPENAPI_ZH.title);
  });

  it("builds tag objects in a stable order for both locales", () => {
    const english = openApiTagObjects("en");
    expect(english[0]).toEqual({ name: "system", description: expect.any(String) });
    expect(openApiTagObjects("zh").map((tag) => tag.name)).toEqual(english.map((tag) => tag.name));
    expect(openApiTagObjects("zh").find((tag) => tag.name === "market")?.description).toBe(
      OPENAPI_ZH.tags.market,
    );
  });
});
