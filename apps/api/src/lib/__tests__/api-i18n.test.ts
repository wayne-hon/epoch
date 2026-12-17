import pino from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { TtlCache } from "../cache";
import { OPENAPI_ZH } from "../openapi-messages";

/**
 * End-to-end localization tests over the real Hono app.
 *
 * No database is needed: locale negotiation runs in middleware, the localized
 * error paths fail before touching storage, and `/docs` + `/openapi.json` are
 * generated from the route registry. That keeps this suite lightweight while
 * still exercising the wiring in `app.ts`.
 */
const logger = pino({ level: "silent" });

const app = createApp({
  db: undefined as never,
  cache: new TtlCache(),
  auth: null,
  config: {
    version: "i18n-test",
    apiUrl: "http://localhost:4000",
    webOrigin: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  },
  logger,
});

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

async function notFoundMessage(headers: Record<string, string> = {}): Promise<string> {
  const response = await app.request("/definitely-not-a-route", { headers });
  expect(response.status).toBe(404);
  const body = (await response.json()) as ErrorBody;
  expect(body.error.code).toBe("NOT_FOUND");
  return body.error.message;
}

const ZH_NOT_FOUND = "请求的资源不存在";
const EN_NOT_FOUND = "The requested resource was not found";

describe("\u6765\u6e90\u4f18\u5148\u7ea7 / locale negotiation over HTTP", () => {
  it("?lang=zh beats a cookie and Accept-Language that say en", async () => {
    const response = await app.request("/definitely-not-a-route?lang=zh", {
      headers: {
        cookie: "epoch.locale=en",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    const body = (await response.json()) as ErrorBody;
    expect(body.error.message).toContain(ZH_NOT_FOUND);
    expect(await notFoundMessage({ "accept-language": "en-US,en;q=0.9" })).toContain(EN_NOT_FOUND);
  });

  it("?lang=en beats a cookie and Accept-Language that say zh", async () => {
    const response = await app.request("/definitely-not-a-route?lang=en", {
      headers: { cookie: "epoch.locale=zh", "accept-language": "zh-CN,zh;q=0.9" },
    });
    const body = (await response.json()) as ErrorBody;
    expect(body.error.message).toContain(EN_NOT_FOUND);
  });

  it("the cookie decides when there is no query parameter", async () => {
    expect(await notFoundMessage({ cookie: "epoch.locale=zh" })).toContain(ZH_NOT_FOUND);
    expect(
      await notFoundMessage({ cookie: "epoch.locale=en", "accept-language": "zh-CN,zh;q=0.9" }),
    ).toContain(EN_NOT_FOUND);
  });

  it("falls back to Accept-Language, then to zh", async () => {
    expect(await notFoundMessage({ "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" })).toContain(
      ZH_NOT_FOUND,
    );
    expect(await notFoundMessage()).toContain(ZH_NOT_FOUND);
    expect(await notFoundMessage({ "accept-language": "fr-FR,en;q=0.7" })).toContain(EN_NOT_FOUND);
  });

  it("ignores an unsupported ?lang and keeps negotiating", async () => {
    const response = await app.request("/definitely-not-a-route?lang=ja", {
      headers: { cookie: "epoch.locale=en" },
    });
    const body = (await response.json()) as ErrorBody;
    expect(body.error.message).toContain(EN_NOT_FOUND);
  });
});

describe("localized error envelopes", () => {
  it("localizes NOT_FOUND without changing the code", async () => {
    const zh = await app.request("/missing?lang=zh");
    const zhBody = (await zh.json()) as ErrorBody;
    expect(zh.status).toBe(404);
    expect(zhBody.error.code).toBe("NOT_FOUND");
    expect(zhBody.error.message).toContain(ZH_NOT_FOUND);
    expect(zhBody.error.requestId).toBeTruthy();

    const en = (await (await app.request("/missing?lang=en")).json()) as ErrorBody;
    expect(en.error.code).toBe("NOT_FOUND");
    expect(en.error.message).toContain(EN_NOT_FOUND);
    expect(en.error.message).not.toBe(zhBody.error.message);
  });

  it("localizes VALIDATION_ERROR", async () => {
    const zhResponse = await app.request("/api/v1/instruments?limit=9999", {
      headers: { "accept-language": "zh-CN" },
    });
    expect(zhResponse.status).toBe(400);
    const zh = (await zhResponse.json()) as ErrorBody;
    expect(zh.error.code).toBe("VALIDATION_ERROR");
    expect(zh.error.message).toContain("请求校验失败");

    const enResponse = await app.request("/api/v1/instruments?limit=9999", {
      headers: { "accept-language": "en-US,en;q=0.9" },
    });
    const en = (await enResponse.json()) as ErrorBody;
    expect(en.error.code).toBe("VALIDATION_ERROR");
    expect(en.error.message).toBe("Request validation failed.");
  });

  it("localizes UNSUPPORTED_MARKET", async () => {
    const zhResponse = await app.request("/api/v1/market/boards?market=us", {
      headers: { "accept-language": "zh-CN" },
    });
    expect(zhResponse.status).toBe(400);
    const zh = (await zhResponse.json()) as ErrorBody;
    expect(zh.error.code).toBe("UNSUPPORTED_MARKET");
    expect(zh.error.message).toContain("不支持");

    const enResponse = await app.request("/api/v1/market/boards?market=us", {
      headers: { "accept-language": "en-US,en;q=0.9" },
    });
    const en = (await enResponse.json()) as ErrorBody;
    expect(en.error.code).toBe("UNSUPPORTED_MARKET");
    expect(en.error.message).toContain("not supported");
  });
});

describe("/docs", () => {
  it("serves a Chinese Scalar page with a language switcher", async () => {
    const response = await app.request("/docs?lang=zh");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();

    expect(html).toContain("<title>Epoch API 参考（中文）</title>");
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain('href="/docs?lang=zh"');
    expect(html).toContain('href="/docs?lang=en"');
    expect(html).toContain('data-locale="zh"');
    expect(html).toMatch(/<a href="\/docs\?lang=zh"[^>]*data-active="true"/);
    // The reference fetches the localized document itself.
    expect(html).toContain("/openapi.json?lang=zh");
    expect(html).toContain("中文");
    expect(html).toContain("English");
  });

  it("serves an English Scalar page whose title differs", async () => {
    const zhHtml = await (await app.request("/docs?lang=zh")).text();
    const response = await app.request("/docs?lang=en");
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("<title>Epoch API Reference</title>");
    expect(html).toContain('lang="en"');
    expect(html).toContain('href="/docs?lang=en"');
    expect(html).toContain("/openapi.json?lang=en");
    expect(html).toMatch(/<a href="\/docs\?lang=en"[^>]*data-active="true"/);
    expect(html).not.toBe(zhHtml);
  });

  it("honours the preference cookie for the page language", async () => {
    const response = await app.request("/docs", {
      headers: { cookie: "epoch.locale=en" },
    });
    expect(await response.text()).toContain("<title>Epoch API Reference</title>");
  });
});

interface Operation {
  operationId?: string;
  summary?: string;
  description?: string;
}

interface Spec {
  info: { title: string; description?: string };
  tags?: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, Operation>>;
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

function operations(spec: Spec): Operation[] {
  const found: Operation[] = [];
  for (const pathItem of Object.values(spec.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (operation) found.push(operation);
    }
  }
  return found;
}

async function spec(lang: "zh" | "en"): Promise<Spec> {
  const response = await app.request(`/openapi.json?lang=${lang}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Spec;
}

describe("/openapi.json", () => {
  it("keeps the research services without retired trading endpoints", async () => {
    const { paths } = await spec("en");
    expect(
      Object.keys(paths).filter((path) =>
        /^\/api\/v1\/(daily|analytics|risk|paper)(?:\/|$)/.test(path),
      ),
    ).toEqual([]);
    expect(paths["/api/v1/agent/sessions"]?.post).toBeDefined();
    expect(paths["/api/v1/research/validate"]?.post).toBeDefined();
  });
  it("localizes info, tags and operation summaries for zh", async () => {
    const zh = await spec("zh");
    const en = await spec("en");

    expect(en.info.title).toBe("Epoch API");
    expect(zh.info.title).toBe("Epoch API 接口文档");
    expect(en.info.description).toContain("Market data");
    expect(zh.info.description).toContain("市场数据");

    const zhHealth = zh.paths["/health"]?.get;
    const enHealth = en.paths["/health"]?.get;
    expect(enHealth?.summary).toBe("Liveness and dependency health");
    expect(zhHealth?.summary).toBe("存活状态与依赖健康检查");
    expect(zhHealth?.summary).not.toBe(enHealth?.summary);

    const zhMarketTag = zh.tags?.find((tag) => tag.name === "market");
    const enMarketTag = en.tags?.find((tag) => tag.name === "market");
    expect(enMarketTag?.description).toContain("Market modules");
    expect(zhMarketTag?.description).toContain("市场");
    expect(zhMarketTag?.description).not.toBe(enMarketTag?.description);
  });

  it("covers every registered operation and description with Chinese translations", async () => {
    const zh = await spec("zh");
    const en = await spec("en");
    const zhOperations = operations(zh);
    const enOperations = operations(en);

    expect(zhOperations.length).toBeGreaterThan(50);
    expect(zhOperations.length).toBe(enOperations.length);

    const missingSummaries = enOperations
      .map((operation) => operation.operationId ?? "(missing operationId)")
      .filter((operationId) => !OPENAPI_ZH.operations[operationId]?.summary);
    expect(missingSummaries).toEqual([]);

    const untranslatedSummaries = enOperations
      .filter((operation) => {
        const zhOperation = zhOperations.find(
          (candidate) => candidate.operationId === operation.operationId,
        );
        return zhOperation !== undefined && zhOperation.summary === operation.summary;
      })
      .map((operation) => operation.operationId);
    expect(untranslatedSummaries).toEqual([]);

    const englishDescriptions = enOperations.filter(
      (operation) => (operation.description ?? "").length > 0,
    );
    expect(englishDescriptions.length).toBeGreaterThan(20);
    const missingDescriptions = englishDescriptions
      .map((operation) => operation.operationId ?? "(missing operationId)")
      .filter((operationId) => !OPENAPI_ZH.operations[operationId]?.description);
    expect(missingDescriptions).toEqual([]);
  });

  it("keeps parallel documents equivalent apart from localized text", async () => {
    const zh = await spec("zh");
    const en = await spec("en");
    expect(Object.keys(zh.paths).sort()).toEqual(Object.keys(en.paths).sort());
    expect(
      operations(zh)
        .map((operation) => operation.operationId)
        .sort(),
    ).toEqual(
      operations(en)
        .map((operation) => operation.operationId)
        .sort(),
    );
  });

  it("defaults to Chinese when no locale is requested", async () => {
    const response = await app.request("/openapi.json");
    const body = (await response.json()) as Spec;
    expect(body.info.title).toBe("Epoch API 接口文档");
  });
});
