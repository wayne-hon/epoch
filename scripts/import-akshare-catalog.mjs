/**
 * Imports the AKShare interface catalog from an extracted wheel.
 *
 * Why a metadata snapshot instead of a runtime dependency: AKShare is Python and
 * we do not want 1000 endpoints behind a Python process. We only need the
 * catalog (name, title, source URL, params) so the interface layer can search,
 * describe and later implement the ones we certify.
 *
 * Usage: node scripts/import-akshare-catalog.mjs <extracted-wheel-dir> <out.json>
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const [root, outPath] = process.argv.slice(2);
if (!root || !outPath) {
  console.error("usage: node scripts/import-akshare-catalog.mjs <wheel-root> <out.json>");
  process.exit(2);
}

const CATEGORY_BY_DIR = {
  stock: "equity",
  index: "index",
  fund: "fund",
  futures: "futures",
  option: "option",
  bond: "bond",
  fx: "fx",
  macro: "macro",
  crypto: "crypto",
  spot: "spot",
  article: "alternative",
  news: "alternative",
  research: "alternative",
  qdii: "fund",
  reits: "fund",
  bank: "macro",
  calendar: "market",
  tool: "tool",
  alternative: "alternative",
  stock_feature: "equity",
  stock_fundamental: "equity",
};

// Internal helpers and registries are not data interfaces (AKTools learned this
// the hard way: exposing `set_proxies` let callers re-route upstream traffic).
const EXCLUDED_SEGMENTS = [
  "akshare/utils/",
  "akshare/registry.py",
  "akshare/datasets.py",
  "akshare/__init__.py",
  "akshare/_version.py",
  "akshare/exceptions.py",
];

const FUNCTION_RE = /^def\s+([a-z][a-z0-9_]*)\s*\(/gm;

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) files.push(...walk(full));
    else if (full.endsWith(".py")) files.push(full);
  }
  return files;
}

function isInternal(file) {
  const normalized = relative(root, file).replaceAll("\\", "/");
  return EXCLUDED_SEGMENTS.some((segment) => normalized.includes(segment));
}

function categoryOf(file) {
  const parts = relative(root, file).split(/[\\/]/);
  const marker = parts.indexOf("akshare");
  const dir = parts[marker + 1] ?? "";
  return CATEGORY_BY_DIR[dir] ?? "other";
}

/** Extracts the docstring block that follows a `def name(` match. */
function docstringAt(source, defIndex) {
  const after = source.slice(defIndex);
  const open = after.indexOf('"""');
  if (open < 0) return "";
  const close = after.indexOf('"""', open + 3);
  if (close < 0) return "";
  return after.slice(open + 3, close);
}

function parseDocstring(doc) {
  const lines = doc
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const title = lines[0] ?? "";
  const urlLine = lines.find((line) => /^https?:\/\//.test(line)) ?? "";
  const params = {};
  const types = {};
  for (const line of lines) {
    const param = line.match(/^:param\s+(\w+)\s*:\s*(.*)$/);
    if (param) params[param[1]] = param[2];
    const type = line.match(/^:type\s+(\w+)\s*:\s*(.*)$/);
    if (type) types[type[1]] = type[2];
  }
  return { title, sourceUrl: urlLine, params, types };
}

const seen = new Map();
let duplicates = 0;

for (const file of walk(root)) {
  if (isInternal(file)) continue;
  const source = readFileSync(file, "utf8");
  const dir = categoryOf(file);
  for (const match of source.matchAll(FUNCTION_RE)) {
    const name = match[1];
    if (!name || seen.has(name)) {
      duplicates += 1;
      continue;
    }
    const docIndex = match.index ?? 0;
    const doc = docstringAt(source, docIndex);
    if (!doc) continue;
    const parsed = parseDocstring(doc);
    if (!parsed.title) continue;
    seen.set(name, {
      id: name,
      title: parsed.title,
      category: dir,
      sourceUrl: parsed.sourceUrl,
      params: Object.keys(parsed.params).map((key) => ({
        name: key,
        description: parsed.params[key],
        type: parsed.types[key] ?? null,
      })),
      module: relative(root, file).replaceAll("\\", "/"),
    });
  }
}

const entries = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
const byCategory = {};
for (const entry of entries) byCategory[entry.category] = (byCategory[entry.category] ?? 0) + 1;

const snapshot = {
  source: "akshare",
  version: "1.20.73",
  generatedAt: new Date().toISOString(),
  note: "Metadata parsed from the published wheel's docstrings; not a runtime dependency.",
  total: entries.length,
  byCategory,
  entries,
};

writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify({ total: entries.length, duplicates, byCategory, bytes: statSync(outPath).size }),
);
