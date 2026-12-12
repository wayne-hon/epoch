import { createRoute, z } from "@hono/zod-openapi";
import { getDataCoverage } from "../services/data-coverage";
import { fetchModelCatalog, ModelCatalogError } from "../services/model-catalog";
import {
  readSystemConfig,
  type SystemConfigView,
  updateSystemConfig,
} from "../services/system-config";

import { jsonContent, requireOperator } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * 系统配置页（环境变量型配置）。
 *
 * - 只暴露**白名单**字段（数据源密钥 / Agent 模型参数 / 预算），不接受任意 env 写入；
 * - GET 永不返回 secret 明文，只返回是否已设置与末四位；
 * - PUT 写入 `.epoch/secret.json` 并同步当前进程 env；因数据源客户端与 Agent
 *   provider 在启动时快照配置，返回值用 `restartRequired` 提示需重启 API。
 */
const ConfigFieldViewSchema = z.object({
  key: z.string(),
  group: z.enum(["datasource", "agent"]),
  kind: z.enum(["secret", "text", "number", "select"]),
  zh: z.string(),
  en: z.string(),
  noteZh: z.string().optional(),
  noteEn: z.string().optional(),
  options: z.array(z.string()).optional(),
  value: z.string().nullable(),
  set: z.boolean(),
  hint: z.string().optional(),
});

const SystemConfigViewSchema = z.object({
  groups: z.array(
    z.object({
      id: z.enum(["datasource", "agent"]),
      fields: z.array(ConfigFieldViewSchema),
    }),
  ),
  restartRequired: z.boolean(),
});

const UpdateSchema = z.object({
  values: z.record(z.string(), z.string().nullable()),
});

const getRoute = createRoute({
  method: "get",
  path: "/api/v1/system/config",
  tags: ["system"],
  summary: "Environment-style configuration (secrets masked)",
  operationId: "getSystemConfig",
  responses: { 200: jsonContent(SystemConfigViewSchema, "Allow-listed configuration") },
});

const putRoute = createRoute({
  method: "put",
  path: "/api/v1/system/config",
  tags: ["system"],
  summary: "Update allow-listed configuration (secret values write-through)",
  operationId: "updateSystemConfig",
  request: { body: { content: { "application/json": { schema: UpdateSchema } } } },
  responses: {
    200: jsonContent(
      z.object({
        updated: z.array(z.string()),
        restartRequired: z.boolean(),
        config: SystemConfigViewSchema,
      }),
      "Updated allow-listed configuration",
    ),
  },
});

const catalogRoute = createRoute({
  method: "post",
  path: "/api/v1/system/models",
  tags: ["system"],
  summary: "Fetch the provider's model catalog with the configured base URL and key",
  operationId: "getModelCatalog",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            baseUrl: z.string().optional(),
            apiKey: z.string().optional(),
            protocol: z.enum(["openai", "anthropic", "gemini"]).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonContent(z.object({ models: z.array(z.string()) }), "Available model ids"),
    400: jsonContent(
      z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
      "Catalog could not be fetched",
    ),
  },
});

const CoverageSchema = z.object({
  markets: z.array(z.object({ id: z.string(), zh: z.string(), en: z.string() })),
  assets: z.array(z.object({ id: z.string(), zh: z.string(), en: z.string() })),
  matrix: z.array(z.object({ market: z.string(), counts: z.record(z.string(), z.number()) })),
  registry: z.record(z.string(), z.object({ capabilities: z.number(), endpoints: z.number() })),
  gaps: z.array(z.string()),
  endpointGroups: z.array(
    z.object({
      market: z.string(),
      asset: z.string(),
      endpoints: z.array(
        z.object({
          id: z.string(),
          capability: z.string(),
          vendor: z.string(),
          tier: z.string(),
          title: z.string(),
        }),
      ),
    }),
  ),
});

const coverageRoute = createRoute({
  method: "get",
  path: "/api/v1/system/coverage",
  tags: ["system"],
  summary: "Market × asset-class data coverage matrix",
  operationId: "getDataCoverage",
  responses: {
    200: jsonContent(CoverageSchema, "Coverage matrix"),
  },
});

type SystemConfigBody = z.infer<typeof SystemConfigViewSchema>;

/** View model → wire body: boundary cast keeps readonly view fields out of the schema type. */
function toBody(view: SystemConfigView): SystemConfigBody {
  return view as unknown as SystemConfigBody;
}
export function registerSystemConfigRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(getRoute, (c) => {
      requireOperator(c.get("auth"), c.get("user"));
      return c.json(toBody(readSystemConfig()), 200);
    })
    .openapi(putRoute, (c) => {
      requireOperator(c.get("auth"), c.get("user"));
      const result = updateSystemConfig(c.req.valid("json").values);
      return c.json({ ...result, config: toBody(readSystemConfig()) }, 200);
    })
    .openapi(coverageRoute, async (c) => {
      const coverage = await getDataCoverage(c.get("db"));
      return c.json(coverage as unknown as z.infer<typeof CoverageSchema>, 200);
    })
    .openapi(catalogRoute, async (c) => {
      requireOperator(c.get("auth"), c.get("user"));
      try {
        const models = await fetchModelCatalog(c.req.valid("json"));
        return c.json({ models }, 200);
      } catch (error) {
        const code = error instanceof ModelCatalogError ? error.code : "catalog_error";
        const message = error instanceof Error ? error.message : "获取模型失败";
        return c.json({ error: { code, message } }, 400);
      }
    });
}
