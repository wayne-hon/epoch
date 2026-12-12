/**
 * Documentation guard.
 *
 * Docs rot in two ways: broken links and one-off files piling up. This check
 * fails the build on both, plus enforces the per-directory file budget and the
 * "every doc starts with an H1" convention. Run with `pnpm docs:check`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = "D:/quanta/epoch";
const docs = join(root, "docs");

const BUDGETS = { design: 15, subsystems: 25, operations: 8 };
const TOTAL_BUDGET = 60;
const FORBIDDEN_FILES = [
  /^m\d+-review\.md$/i,
  /^task-\d+/i,
  /^(notes|wip|tmp)-.*\.md$/i,
  /^code-review-.*\.md$/i,
  /^completion-.*\.md$/i,
];
const FORBIDDEN_DIRS = ["history", "reviews", "architecture-notes", "screenshots"];
const STALE_REFERENCES = [
  "docs/history/reviews/",
  "docs/architecture-notes/",
  "docs/screenshots/",
  "../history/",
];

const problems = [];
const warnings = [];

/**
 * Design docs describe what *is*, not how we got here. Change history belongs
 * in `docs/history.md`; a decision diary in `design/` ages badly and misleads
 * readers about current behaviour.
 */
const DESIGN_HISTORY_MARKERS = [
  { pattern: /决策日期/, label: "decision date" },
  { pattern: /状态：已定/, label: "frozen decision status" },
  { pattern: /退场|下架|弃用/, label: "deprecation narrative" },
  { pattern: /第\s*\d+\s*轮/, label: "round number" },
  { pattern: /\bM\d{1,2}\b/, label: "milestone id" },
  { pattern: /实测时间[:：]|实测于/, label: "measurement date" },
  { pattern: /尚未开始|尚未实现|还没开始/, label: "progress narrative" },
  { pattern: /决定稿/, label: "draft decision" },
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (["node_modules", ".next", ".turbo", ".data", "assets", "data"].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

// 1) forbidden directories
for (const dir of FORBIDDEN_DIRS) {
  if (existsSync(join(docs, dir))) problems.push(`forbidden directory still exists: docs/${dir}/`);
}

const mdFiles = walk(docs).filter((file) => file.endsWith(".md"));

// 2) budgets
for (const [dir, budget] of Object.entries(BUDGETS)) {
  const count = mdFiles.filter((file) => file.startsWith(`${join(docs, dir)}/`)).length;
  if (count > budget)
    problems.push(`docs/${dir}/ has ${count} files (budget ${budget}); merge before adding`);
}
if (mdFiles.length > TOTAL_BUDGET) {
  problems.push(`docs has ${mdFiles.length} markdown files (budget ${TOTAL_BUDGET})`);
}

// 3) per-file checks
for (const file of mdFiles) {
  const rel = relative(docs, file).replaceAll("\\", "/");
  const name = file.split(/[\\/]/).pop();

  for (const pattern of FORBIDDEN_FILES) {
    if (pattern.test(name)) problems.push(`${rel}: forbidden one-off filename (${name})`);
  }

  const text = readFileSync(file, "utf8");

  if (!/^#\s+\S/m.test(text)) problems.push(`${rel}: missing H1 heading`);

  for (const stale of STALE_REFERENCES) {
    if (text.includes(stale)) problems.push(`${rel}: references removed path "${stale}"`);
  }

  // design/ must stay normative: no journey, no round numbers, no status diary
  if (rel.startsWith("design/")) {
    for (const { pattern, label } of DESIGN_HISTORY_MARKERS) {
      if (pattern.test(text))
        problems.push(`${rel}: design doc contains ${label} (move to history.md)`);
    }
  }

  // 4) relative links resolve
  const linkPattern = /\[[^\]]*\]\(([^)\s]+)\)/g;
  for (const match of text.matchAll(linkPattern)) {
    const target = match[1];
    if (!target || /^(https?:|mailto:|#)/.test(target)) continue;
    const clean = target.split("#")[0];
    if (!clean) continue;
    const resolved = resolve(dirname(file), decodeURIComponent(clean));
    if (!existsSync(resolved)) problems.push(`${rel}: broken link -> ${target}`);
  }

  // 5) stale-date reminder (documents carry "最后核对"; warn when older than 90 days)
  const checked = /最后核对：(\d{4}-\d{2}-\d{2})/.exec(text);
  if (checked) {
    const ageDays = (Date.now() - Date.parse(checked[1])) / 86_400_000;
    if (ageDays > 90)
      warnings.push(`${rel}: last verified ${checked[1]} (${Math.round(ageDays)} days ago)`);
  }
}

if (warnings.length > 0) {
  console.log(`docs warnings (${warnings.length}):`);
  for (const line of warnings) console.log(`  ! ${line}`);
}

if (problems.length > 0) {
  console.error(`docs check failed (${problems.length}):`);
  for (const line of problems) console.error(`  x ${line}`);
  process.exit(1);
}

console.log(`docs check ok: ${mdFiles.length} markdown files, ${warnings.length} warnings`);
