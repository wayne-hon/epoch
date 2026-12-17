import type { EndpointDefinition } from "./definition";
import { biyingManifest, routeId, routeOrigin } from "./endpoints/biying-manifest";

// Only compare public metadata. Examples and their credentials are never fetched,
// persisted or reported; an origin or path-prefix change requires human review.
export function documentRoutes(html: string) {
  const entries = new Map<string, string>();
  for (const [tag] of html.matchAll(/<a\s[^>]*\bdata-api-id\s*=[^>]*>/gi)) {
    const fields = new Map(
      Array.from(tag.matchAll(/\bdata-(api-id|api-url)\s*=\s*["']([^"']+)["']/gi), (m) => [
        m[1],
        m[2],
      ]),
    );
    const id = fields.get("api-id"),
      url = fields.get("api-url");
    if (!id || !url || !/^\d+$/.test(id)) continue;
    const route = new URL(url);
    if (route.protocol !== "https:" || !route.hostname.endsWith(".biyingapi.com")) continue;
    const key = route.origin + route.pathname;
    if (entries.has(id) && entries.get(id) !== key) throw new Error("Conflicting document IDs");
    entries.set(id, key);
  }
  if (!entries.size) throw new Error("No usable documentation navigation");
  return entries;
}

export function auditBiying(endpoints: readonly EndpointDefinition[], routes: Iterable<string>) {
  const templates = [...new Set(routes)];
  const adapters = endpoints.filter((e) => e.provider === "biying");
  const unmatched = adapters
    .filter(
      (e) => !templates.some((url) => url === e.sourceUrl || url.startsWith(`${e.sourceUrl}/`)),
    )
    .map((e) => e.id);
  return {
    templates: templates.length,
    adapters: adapters.length,
    matched: adapters.length - unmatched.length,
    unmatched,
  };
}

/** Reverse check by public document ID, including alternate paths on one adapter. */
export function auditBiyingDocuments(
  endpoints: readonly EndpointDefinition[],
  docs: ReadonlyMap<string, string>,
) {
  const known = new Set(biyingManifest.map((r) => String(r[0])));
  const extra = [...docs.keys()].filter((id) => !known.has(id));
  const missing: number[] = [],
    changed: number[] = [],
    dedicated: number[] = [],
    pro: number[] = [];
  for (const r of biyingManifest) {
    const url = docs.get(String(r[0]));
    if (!url) {
      missing.push(r[0]);
      continue;
    }
    if (r[4] === "enterprise") {
      dedicated.push(r[0]);
      continue;
    }
    if (r[4] === "pro") {
      pro.push(r[0]);
      if (!url.startsWith(`${routeOrigin(r[0])}${r[3]}/`)) changed.push(r[0]);
      continue;
    }
    const e = endpoints.find((e) => e.id === routeId(r));
    const prefix = `${routeOrigin(r[0])}${r[3]}/`;
    if (!e || !url.startsWith(prefix)) changed.push(r[0]);
  }
  return { documents: docs.size, extra, missing, changed, dedicated, pro };
}

/** Parse only the published cadence. Unknown wording is drift, not a new job. */
export function publishedRule(text: string) {
  const value = text.replace(/\s+/g, "");
  const fixed = /^(每日|每周六)(\d{2}:\d{2})$/.exec(value);
  if (fixed) return (fixed[1] === "每周六" ? "sat " : "") + fixed[2];
  const hour = /^每日(\d{1,2})点$/.exec(value);
  if (hour) return `${hour[1]!.padStart(2, "0")}:00`;
  const times = value.match(/\d{2}:\d{2}/g);
  if (times?.length && value.includes("每日"))
    return (value.startsWith("分钟级别") ? "bars " : "") + times.join("-");
  const interval = /交易时(?:间段|段)约?每?(\d+)分钟/.exec(value);
  if (interval) return `live:${Number(interval[1]) * 60}`;
  if (/^(?:交易时间段|交易时段|盘中)?实时(?:更新)?$/.test(value)) return "live";
  if (value.includes("盘后") && /归档|增量/.test(value)) return "archive";
  return null;
}
export function auditPublishedRules(html: string) {
  const sections = html.split(/<h1\b/i).slice(1);
  const ids = Array.from(documentRoutes(html).keys());
  if (sections.length !== ids.length) throw Error("Missing BY publication metadata");
  const changed: number[] = [];
  for (const [index, section] of sections.entries()) {
    const doc = Number(ids[index]);
    const route = biyingManifest.find((r) => r[0] === doc);
    if (!route || route[4] === "pro" || route[4] === "enterprise") continue;
    const title = section.split("</h1>")[0]?.split(">").at(-1)?.trim();
    const update = section.replace(/<[^>]+>/g, " ").match(/数据更新\s*([\s\S]*?)\s*请求频率/);
    if (title !== route[1] || !update || publishedRule(update[1]!) !== route[6]) changed.push(doc);
  }
  return changed;
}
