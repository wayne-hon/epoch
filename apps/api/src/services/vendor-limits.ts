import { readSecretFile, writeSecretFile } from "./system-config";

/**
 * 每个数据源（厂商）的调用规则：日预算与最小请求间隔。
 *
 * 规则写成 `DATASOURCE_<PREFIX>_DAILY_BUDGET` / `DATASOURCE_<PREFIX>_MIN_INTERVAL_MS`
 * 环境变量并持久化到 `.epoch/secret.json`；host-policy 解析时具体厂商优先于
 * 全局 `DATASOURCE_DAILY_BUDGET`，全局优先于内置表。
 *
 * 注意：HostGovernor 在首次访问某 host 时缓存策略，因此保存后需重启 API 才
 * 对所有已建客户端生效（返回值 `restartRequired`）。
 */

export interface VendorLimitDefinition {
  vendor: string;
  prefix: string;
  hosts: string[];
  defaultDailyBudget: number;
  defaultMinIntervalMs: number;
}

export const VENDOR_LIMITS: readonly VendorLimitDefinition[] = [
  {
    vendor: "biying",
    prefix: "BIYING",
    hosts: ["api.biyingapi.com", "vip.biyingapi.com"],
    defaultDailyBudget: 5_000,
    defaultMinIntervalMs: 500,
  },
  {
    vendor: "fuyao",
    prefix: "FUYAO",
    hosts: ["fuyao.aicubes.cn"],
    defaultDailyBudget: 2_000,
    defaultMinIntervalMs: 400,
  },
  {
    vendor: "tushare",
    prefix: "TUSHARE",
    hosts: ["api.tushare.pro"],
    defaultDailyBudget: 500,
    defaultMinIntervalMs: 1_000,
  },
  {
    vendor: "eastmoney",
    prefix: "EASTMONEY",
    hosts: ["push2.eastmoney.com", "push2his.eastmoney.com", "datacenter-web.eastmoney.com"],
    defaultDailyBudget: 500,
    defaultMinIntervalMs: 3_000,
  },
  {
    vendor: "tencent",
    prefix: "TENCENT",
    hosts: ["qt.gtimg.cn", "web.ifzq.gtimg.cn"],
    defaultDailyBudget: 2_000,
    defaultMinIntervalMs: 1_500,
  },
  {
    vendor: "sina",
    prefix: "SINA",
    hosts: ["hq.sinajs.cn", "money.finance.sina.com.cn"],
    defaultDailyBudget: 2_000,
    defaultMinIntervalMs: 1_000,
  },
];

export interface VendorLimitRow extends VendorLimitDefinition {
  /** Configured override; null means "use the built-in default". */
  dailyBudget: number | null;
  minIntervalMs: number | null;
}

function parsePositive(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw.length === 0) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function readVendorLimits(): VendorLimitRow[] {
  return VENDOR_LIMITS.map((definition) => ({
    ...definition,
    dailyBudget: parsePositive(`DATASOURCE_${definition.prefix}_DAILY_BUDGET`),
    minIntervalMs: parsePositive(`DATASOURCE_${definition.prefix}_MIN_INTERVAL_MS`),
  }));
}

export interface VendorLimitPatch {
  dailyBudget?: number | null;
  minIntervalMs?: number | null;
}

export interface VendorLimitsUpdateResult {
  updated: string[];
  restartRequired: boolean;
}

/** Persist vendor call rules; null/0 removes the override (falls back to defaults). */
export function updateVendorLimits(
  patches: Record<string, VendorLimitPatch | undefined>,
): VendorLimitsUpdateResult {
  const known = new Map(VENDOR_LIMITS.map((definition) => [definition.vendor, definition]));
  const file = readSecretFile();
  const updated: string[] = [];

  const apply = (prefix: string, suffix: string, value: number | null | undefined): void => {
    const key = `DATASOURCE_${prefix}_${suffix}`;
    if (value === null || value === undefined || value <= 0) {
      delete file[key];
      delete process.env[key];
    } else {
      file[key] = String(Math.round(value));
      process.env[key] = file[key];
    }
  };

  for (const [vendor, patch] of Object.entries(patches)) {
    const definition = known.get(vendor);
    if (definition === undefined || patch === undefined) continue;
    apply(definition.prefix, "DAILY_BUDGET", patch.dailyBudget);
    apply(definition.prefix, "MIN_INTERVAL_MS", patch.minIntervalMs);
    updated.push(vendor);
  }
  if (updated.length > 0) writeSecretFile(file);
  return { updated, restartRequired: updated.length > 0 };
}
