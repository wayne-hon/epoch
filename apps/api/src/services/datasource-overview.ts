import {
  defaultVendorEnv,
  endpointRegistry,
  listCapabilities,
  listVendors,
  priorityVendorIds,
  resolveCapabilityChain,
  resolveHostPolicy,
  vendorIdOf,
  vendorMissingEnv,
  vendorStates,
} from "@epoch/datasource";

/**
 * One read model for the datasource console page.
 *
 * The page answers three operator questions in one place:
 * 1. **谁在服务这个能力、优先级如何** —— 每个 capability 的解析后链路
 *    （tier、vendor、spare），以及生效中的 vendor 优先级；
 * 2. **每个源的配置与治理参数** —— host 级 minInterval/并发/日预算/退避，
 *    这些是"能不能放开跑"的唯一依据；
 * 3. **所有相关 env 开关是否就位** —— 密钥只显示是否配置，绝不回显。
 *
 * 它是纯函数：没有网络调用、没有探测，只读注册表与进程环境（与
 * `resolveCapabilityChain` 同一套数据源），所以几十毫秒内就能渲染。
 */

export interface DatasourceOverviewEnv {
  key: string;
  /** Masked preview; `null` when unset. Secrets never leave the server. */
  value: string | null;
  configured: boolean;
  secret: boolean;
  note: string;
}

export interface DatasourceOverviewChainRow {
  /** 1-based position in the resolved chain (execution priority). */
  priority: number;
  endpointId: string;
  vendor: string | null;
  vendorName: string | null;
  tier: string | null;
  title: string | null;
  host: string | null;
  /** Usable as a primary source; false = spare tyre (blocked/pinned). */
  runnable: boolean;
  spare: boolean;
  minIntervalMs: number | null;
  maxConcurrent: number | null;
  dailyBudget: number | null;
  jitterMs: number | null;
  cacheTtlSec: number | null;
}

export interface DatasourceOverviewCapability {
  id: string;
  available: boolean;
  primary: string | null;
  endpoints: DatasourceOverviewChainRow[];
  excluded: Array<{ id: string; reason: string }>;
}

export interface DatasourceOverviewVendor {
  id: string;
  name: string;
  costTier: string;
  status: string;
  needsEnv: string[];
  /** How many registered endpoints this vendor serves (in any chain). */
  endpointCount: number;
  /** How many capabilities it serves (with at least one endpoint). */
  capabilityCount: number;
  /** The relationship the console renders: capability → this vendor's endpoints. */
  capabilities: Array<{ id: string; endpointIds: string[] }>;
}

export interface DatasourceOverview {
  vendors: DatasourceOverviewVendor[];
  vendorPriority: string[];
  capabilities: DatasourceOverviewCapability[];
  env: DatasourceOverviewEnv[];
  totals: { vendors: number; capabilities: number; endpoints: number; paidVendors: number };
  generatedAt: string;
}

const ENV_FLAGS: ReadonlyArray<Omit<DatasourceOverviewEnv, "value" | "configured">> = [
  { key: "VENDOR_PRIORITY", secret: false, note: "逗号分隔的厂商优先级；控制面可改写" },
  { key: "VENDOR_DISABLE", secret: false, note: "逗号分隔的禁用厂商" },
  { key: "DATASOURCE_DAILY_BUDGET", secret: false, note: "覆盖所有 host 的每日请求预算" },
  { key: "DATASOURCE_APPLY_TIERS", secret: false, note: "启动时应用探针结论/人工 pin（1=启用）" },
  { key: "DATASOURCE_TIER_POLICY", secret: false, note: "探针结论策略：downgrade-only / off" },
  { key: "DATASOURCE_PROBE_INTERVAL_MIN", secret: false, note: "自动探针间隔（分钟，0=关闭）" },
  { key: "DATASOURCE_PROBE_REPORT", secret: false, note: "探针报告路径" },
  { key: "DATASOURCE_ADMIN_TOKEN", secret: true, note: "探针管理接口令牌" },
  { key: "INGEST_DAILY_ENDPOINT", secret: false, note: "日线增量默认走哪个端点" },
  { key: "JOBS_ENABLED", secret: false, note: "收盘后数据链是否自动调度（0=关闭）" },
  { key: "DATABASE_URL", secret: true, note: "数据库连接（sqlite://…）" },
];

function maskedValue(key: string, secret: boolean): string | null {
  const raw = process.env[key]?.trim();
  if (raw === undefined || raw.length === 0) return null;
  if (secret) return `${raw.slice(0, 3)}…(${raw.length})`;
  return raw.length > 80 ? `${raw.slice(0, 77)}…` : raw;
}

/** Host policy for one endpoint's upstream host, or null when unknown. */
function policyOf(host: string | null) {
  if (host === null) return null;
  try {
    return resolveHostPolicy(host);
  } catch {
    return null;
  }
}

function hostOf(sourceUrl: string): string | null {
  try {
    return new URL(sourceUrl).host;
  } catch {
    return null;
  }
}

export function getDatasourceOverview(): DatasourceOverview {
  const env = defaultVendorEnv();
  const vendorInfo = new Map(listVendors(env).map((vendor) => [vendor.id, vendor]));
  const vendors = vendorStates(env).map((state) => ({
    id: state.id,
    name: state.name,
    costTier: String(state.costTier ?? "unknown"),
    status: String(state.status ?? "unknown"),
    needsEnv: vendorMissingEnv(vendorInfo.get(state.id) ?? state, env),
  }));

  const capabilities = listCapabilities().map((capability) => {
    const chain = resolveCapabilityChain(capability.id);
    const rows: DatasourceOverviewChainRow[] = chain.endpoints.map((endpointId, index) => {
      const definition = endpointRegistry.get(endpointId);
      const host = definition ? hostOf(definition.sourceUrl) : null;
      const policy = policyOf(host);
      const vendorId = vendorIdOf(endpointId) ?? null;
      return {
        priority: index + 1,
        endpointId,
        vendor: vendorId,
        vendorName: vendorId === null ? null : (vendorInfo.get(vendorId)?.name ?? null),
        tier: definition?.tier ?? null,
        title: definition?.title ?? null,
        host,
        runnable: !chain.spares.includes(endpointId),
        spare: chain.spares.includes(endpointId),
        minIntervalMs: policy?.minIntervalMs ?? null,
        maxConcurrent: policy?.maxConcurrent ?? null,
        dailyBudget: policy?.dailyBudget ?? null,
        jitterMs: policy?.jitterMs ?? null,
        cacheTtlSec: definition?.cacheTtlSec ?? null,
      };
    });
    return {
      id: capability.id,
      available: capability.available,
      primary: chain.primary ?? null,
      endpoints: rows,
      excluded: chain.excluded.map((skip) => ({ id: skip.id, reason: skip.reason })),
    };
  });

  // Relationship index: capability → endpoints, pivoted by vendor.
  const byVendor = new Map<string, Map<string, string[]>>();
  let endpointTotal = 0;
  for (const capability of capabilities) {
    for (const row of capability.endpoints) {
      endpointTotal += 1;
      const vendorId = row.vendor;
      if (vendorId === null) continue;
      const perVendor = byVendor.get(vendorId) ?? new Map<string, string[]>();
      const ids = perVendor.get(capability.id) ?? [];
      ids.push(row.endpointId);
      perVendor.set(capability.id, ids);
      byVendor.set(vendorId, perVendor);
    }
  }
  const vendorDetails = vendors.map((vendor) => {
    const perVendor = byVendor.get(vendor.id);
    const capabilitiesOfVendor =
      perVendor === undefined
        ? []
        : [...perVendor.entries()].map(([id, endpointIds]) => ({ id, endpointIds }));
    const endpointCount = capabilitiesOfVendor.reduce(
      (sum, entry) => sum + entry.endpointIds.length,
      0,
    );
    return {
      ...vendor,
      endpointCount,
      capabilityCount: capabilitiesOfVendor.length,
      capabilities: capabilitiesOfVendor,
    };
  });

  return {
    vendors: vendorDetails,
    vendorPriority: priorityVendorIds(env),
    capabilities,
    env: ENV_FLAGS.map((flag) => ({
      ...flag,
      value: maskedValue(flag.key, flag.secret),
      configured: maskedValue(flag.key, flag.secret) !== null,
    })),
    totals: {
      vendors: vendorDetails.length,
      capabilities: capabilities.length,
      endpoints: endpointTotal,
      paidVendors: vendorDetails.filter((vendor) => vendor.costTier === "paid").length,
    },
    generatedAt: new Date().toISOString(),
  };
}
