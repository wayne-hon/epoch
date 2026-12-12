import { z } from "@hono/zod-openapi";

/** One operator-facing row of a capability chain. */
export const DatasourceChainRowSchema = z
  .object({
    priority: z.number().int(),
    endpointId: z.string(),
    vendor: z.string().nullable(),
    vendorName: z.string().nullable(),
    tier: z.string().nullable(),
    title: z.string().nullable(),
    host: z.string().nullable(),
    runnable: z.boolean(),
    spare: z.boolean(),
    minIntervalMs: z.number().nullable(),
    maxConcurrent: z.number().nullable(),
    dailyBudget: z.number().nullable(),
    jitterMs: z.number().nullable(),
    cacheTtlSec: z.number().nullable(),
  })
  .openapi("DatasourceChainRow");

export const DatasourceCapabilitySchema = z
  .object({
    id: z.string(),
    available: z.boolean(),
    primary: z.string().nullable(),
    endpoints: z.array(DatasourceChainRowSchema),
    excluded: z.array(z.object({ id: z.string(), reason: z.string() })),
  })
  .openapi("DatasourceCapability");

export const DatasourceVendorSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    costTier: z.string(),
    status: z.string(),
    needsEnv: z.array(z.string()),
    endpointCount: z.number().int().nonnegative(),
    capabilityCount: z.number().int().nonnegative(),
    capabilities: z.array(z.object({ id: z.string(), endpointIds: z.array(z.string()) })),
  })
  .openapi("DatasourceVendor");

export const DatasourceEnvFlagSchema = z
  .object({
    key: z.string(),
    value: z.string().nullable(),
    configured: z.boolean(),
    secret: z.boolean(),
    note: z.string(),
  })
  .openapi("DatasourceEnvFlag");

export const DatasourceOverviewSchema = z
  .object({
    vendors: z.array(DatasourceVendorSchema),
    vendorPriority: z.array(z.string()),
    capabilities: z.array(DatasourceCapabilitySchema),
    env: z.array(DatasourceEnvFlagSchema),
    totals: z.object({
      vendors: z.number().int().nonnegative(),
      capabilities: z.number().int().nonnegative(),
      endpoints: z.number().int().nonnegative(),
      paidVendors: z.number().int().nonnegative(),
    }),
    generatedAt: z.string(),
  })
  .openapi("DatasourceOverview");

export const VendorPriorityRequestSchema = z
  .object({
    /** Vendor ids, highest priority first. Unknown ids are rejected. */
    vendorIds: z.array(z.string()).min(1),
  })
  .openapi("VendorPriorityRequest");

export type DatasourceOverviewResponse = z.infer<typeof DatasourceOverviewSchema>;
