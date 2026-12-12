import type { Locale } from "./config";
import type { Dictionary, TranslationKey } from "./dictionary";

/**
 * Dynamic translation keys are resolved through explicit helpers rather than
 * template-literal casts at each call site. The known sets are declared once so
 * the compiler keeps every consumer honest.
 */
const MARKETS = ["cn", "us", "hk", "crypto"] as const;
const ASSET_CLASSES = ["equity", "etf", "index", "crypto", "fx"] as const;
const AGENT_STATUSES = ["ready", "analyzing", "connecting", "offline"] as const;

export type KnownMarket = (typeof MARKETS)[number];
export type KnownAssetClass = (typeof ASSET_CLASSES)[number];
export type KnownAgentStatus = (typeof AGENT_STATUSES)[number];

export function isKnownMarket(value: string): value is KnownMarket {
  return (MARKETS as readonly string[]).includes(value);
}

export function isKnownAssetClass(value: string): value is KnownAssetClass {
  return (ASSET_CLASSES as readonly string[]).includes(value);
}

export function marketLabelKey(market: string): TranslationKey {
  return isKnownMarket(market) ? `market.${market}` : "market.label";
}

export function assetClassLabelKey(assetClass: string): TranslationKey {
  return isKnownAssetClass(assetClass) ? `markets.filter.${assetClass}` : "markets.filter.all";
}

export function agentStatusKey(status: string): TranslationKey {
  return (AGENT_STATUSES as readonly string[]).includes(status)
    ? (`agent.${status}` as TranslationKey)
    : "agent.connecting";
}

export function toolLabelKey(tool: string, dictionary: Dictionary): TranslationKey | null {
  const key = `agent.tool.${tool}` as TranslationKey;
  return key in dictionary ? key : null;
}

export function translate(
  dictionary: Dictionary,
  key: TranslationKey,
  params?: Record<string, string | number>,
): string {
  const template: string = dictionary[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match: string, name: string) =>
    name in params ? String(params[name]) : `{${name}}`,
  );
}

export function localeTag(locale: Locale): string {
  return locale === "zh" ? "zh-CN" : "en-US";
}
