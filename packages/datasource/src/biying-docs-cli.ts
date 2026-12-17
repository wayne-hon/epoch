import {
  auditBiying,
  auditBiyingDocuments,
  auditPublishedRules,
  documentRoutes,
} from "./biying-docs";
import { builtinEndpoints } from "./endpoints";

async function page(path: string) {
  const response = await fetch(`https://www.biyingapi.com/${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(35000),
  });
  if (!response.ok) throw new Error(`Document HTTP ${response.status}`);
  return response.text();
}

const index = await page("doc-center");
const pages = new Set(
  Array.from(index.matchAll(/href=["']\/(doc_[a-z0-9_]+)["']/gi), (m) => m[1]!),
);
if (!pages.size || pages.size > 16) throw new Error("Check the documentation index format");
let cadence: number[] | undefined;
const routes = new Map<string, string>();
for (const path of pages) {
  try {
    const html = await page(path);
    const entries = documentRoutes(html);
    if (!cadence) cadence = auditPublishedRules(html);
    console.log(path, entries.size, "navigation entries");
    for (const [id, route] of entries) {
      if (routes.has(id) && routes.get(id) !== route) throw new Error("Document conflict");
      routes.set(id, route);
    }
  } catch {
    console.error(path, "unavailable or contract changed");
    process.exitCode = 1;
  }
}
const report = {
  cadence,
  ...auditBiying(builtinEndpoints, routes.values()),
  ...auditBiyingDocuments(builtinEndpoints, routes),
};
console.log(JSON.stringify(report));
if (
  !cadence ||
  cadence.length ||
  report.unmatched.length ||
  report.extra.length ||
  report.missing.length ||
  report.changed.length
)
  process.exitCode = 1;
