import { isKnownVendor, parseVendorList } from "@epoch/datasource";
import { getFlag, setFlag } from "@epoch/db";
import { createRoute, z } from "@hono/zod-openapi";
import {
  DatasourceOverviewSchema,
  VendorPriorityRequestSchema,
} from "../contracts/datasource-overview";
import { getDatasourceOverview } from "../services/datasource-overview";
import { readVendorLimits, updateVendorLimits } from "../services/vendor-limits";
import { jsonContent, requireOperator } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * 数据源控制台：把「能力 → 链路 → 治理参数 → 环境开关」和「厂商优先级」放在
 * 一个可读、可改的界面上。
 *
 * 优先级不是另造一套执行逻辑：它写回 `VENDOR_PRIORITY` 这个既有约定
 * （`resolveCapabilityChain` 每次请求都会读它），同时持久化到 `system_flags`，
 * 重启后由启动流程恢复。因此改优先级 = 立刻改变下一次解析出的链路，
 * 不需要重启、也不会与已有 fallback 图冲突。
 */

const VendorLimitRowSchema = z.object({
  vendor: z.string(),
  prefix: z.string(),
  hosts: z.array(z.string()),
  defaultDailyBudget: z.number(),
  defaultMinIntervalMs: z.number(),
  dailyBudget: z.number().nullable(),
  minIntervalMs: z.number().nullable(),
});

const VendorLimitsViewSchema = z.object({ vendors: z.array(VendorLimitRowSchema) });

const VendorLimitsUpdateSchema = z.object({
  vendors: z.record(
    z.string(),
    z.object({
      dailyBudget: z.number().nullable().optional(),
      minIntervalMs: z.number().nullable().optional(),
    }),
  ),
});

const vendorLimitsGetRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/vendor-limits",
  tags: ["datasource"],
  summary: "Per-vendor call rules (daily budget / min interval), env-backed",
  operationId: "getVendorLimits",
  responses: { 200: jsonContent(VendorLimitsViewSchema, "Per-vendor call rules") },
});

const vendorLimitsPutRoute = createRoute({
  method: "put",
  path: "/api/v1/datasource/vendor-limits",
  tags: ["datasource"],
  summary: "Update per-vendor call rules (persist to .epoch/secret.json)",
  operationId: "setVendorLimits",
  request: {
    body: { content: { "application/json": { schema: VendorLimitsUpdateSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({
        updated: z.array(z.string()),
        restartRequired: z.boolean(),
        vendors: z.array(VendorLimitRowSchema),
      }),
      "Updated per-vendor call rules",
    ),
  },
});

const overviewRoute = createRoute({
  method: "get",
  path: "/api/v1/datasource/overview",
  tags: ["datasource"],
  summary: "Capabilities, resolved chains, host policies and env switches",
  operationId: "getDatasourceOverview",
  responses: {
    200: jsonContent(DatasourceOverviewSchema, "Datasource console read model"),
  },
});

const priorityRoute = createRoute({
  method: "put",
  path: "/api/v1/datasource/vendor-priority",
  tags: ["datasource"],
  summary: "Reorder vendor priority (applies immediately, persists across restarts)",
  operationId: "setVendorPriority",
  request: {
    body: { content: { "application/json": { schema: VendorPriorityRequestSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({ vendorPriority: z.array(z.string()) }),
      "The priority now in effect",
    ),
    400: jsonContent(z.object({ error: z.string() }), "Unknown vendor id"),
  },
});

export const VENDOR_PRIORITY_FLAG = "datasource.vendorPriority";

/** Restore a persisted priority at boot (before the first capability request). */
export async function loadPersistedVendorPriority(
  db: Parameters<typeof getFlag>[0],
): Promise<string[]> {
  const stored = await getFlag<{ vendorIds?: string[] }>(db, VENDOR_PRIORITY_FLAG);
  const vendorIds = Array.isArray(stored?.value.vendorIds)
    ? stored.value.vendorIds.filter(
        (id): id is string => typeof id === "string" && isKnownVendor(id),
      )
    : [];
  if (vendorIds.length > 0) process.env.VENDOR_PRIORITY = vendorIds.join(",");
  return vendorIds;
}

export function registerDatasourceConsoleRoutes<S extends Schema, B extends string>(
  app: ApiApp<S, B>,
) {
  const withOverview = app.openapi(overviewRoute, (c) => c.json(getDatasourceOverview(), 200));

  return withOverview
    .openapi(priorityRoute, async (c) => {
      requireOperator(c.get("auth"), c.get("user"));
      const { vendorIds } = c.req.valid("json");
      const unknown = vendorIds.filter((id) => !isKnownVendor(id));
      if (unknown.length > 0) {
        return c.json({ error: `unknown vendor id(s): ${unknown.join(", ")}` }, 400);
      }
      // Keep the list de-duplicated but preserve the operator's order.
      const ordered = [...new Set(parseVendorList(vendorIds.join(",")))];
      process.env.VENDOR_PRIORITY = ordered.join(",");
      await setFlag(c.get("db"), {
        key: VENDOR_PRIORITY_FLAG,
        value: { vendorIds: ordered },
        reason: "datasource console: vendor priority",
      });
      return c.json({ vendorPriority: ordered }, 200);
    })
    .openapi(vendorLimitsGetRoute, (c) => c.json({ vendors: readVendorLimits() }, 200))
    .openapi(vendorLimitsPutRoute, (c) => {
      requireOperator(c.get("auth"), c.get("user"));
      const result = updateVendorLimits(c.req.valid("json").vendors);
      return c.json({ ...result, vendors: readVendorLimits() }, 200);
    });
}
