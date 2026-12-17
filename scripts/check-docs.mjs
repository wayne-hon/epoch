import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const index = "docs/README.md";
const categories = JSON.parse(readFileSync(resolve(root, "config/knowledge.json"), "utf8"));
const groups = new Map(
  categories.map(({ folder, title }) => [folder ? `docs/${folder}` : "docs", title]),
);
const publicFolders = new Set(
  categories
    .filter((category) => category.library === "business")
    .map((category) => `docs/${category.folder}`),
);
const regions = /<!-- knowledge:start -->[\s\S]*?<!-- knowledge:end -->/g;
const sourceRoots =
  /^(?:apps|packages|platforms|scripts|config|\.github)(?:\/|$)|^(?:package\.json|biome\.json|pnpm-workspace\.yaml|tsconfig\.base\.json)$/;
const pathOf = (p) => relative(root, resolve(root, p)).replaceAll("\\", "/");
const read = (path) => readFileSync(resolve(root, path), "utf8").replaceAll("\r\n", "\n");

// Check prose, not Markdown examples inside fenced code blocks.
function prose(text) {
  let fence = "";
  const lines = text.split("\n").filter((line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      return false;
    }
    if (marker) fence = marker;
    return !marker;
  });
  return { text: lines.join("\n"), unclosed: Boolean(fence) };
}

function links(text) {
  return [...text.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)].map((match) => match[1]);
}

function catalog(pages) {
  const lines = ["<!-- knowledge:start -->", "", "## 全部主题", ""];
  for (const [folder, label] of groups) {
    lines.push(`### ${label}`, "");
    for (const page of pages.filter((p) => dirname(p.file) === folder)) {
      lines.push(`- [${page.title}](${page.file.slice(5)})`);
    }
    lines.push("");
  }
  return [...lines, "<!-- knowledge:end -->"].join("\n");
}

function git(...args) {
  return execFileSync("git", ["-c", "core.safecrlf=false", ...args], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
}

function changedPaths(args) {
  if (args[0] === "--base") {
    if (!/^[a-f0-9]{40}$/i.test(args[1] ?? ""))
      throw new Error("--base requires a full commit SHA");
    return git("diff", "--name-only", "--no-renames", "-z", `${args[1]}...HEAD`, "--");
  }
  if (args.length) return args.map((arg) => pathOf(resolve(arg)));
  return [
    ...git("diff", "--name-only", "--no-renames", "-z", "HEAD", "--"),
    ...git("ls-files", "--others", "--exclude-standard", "-z"),
  ];
}

function report(pages, paths) {
  const changed = new Set(paths);
  const code = [...changed].filter((p) => sourceRoots.test(p) && !p.endsWith("/next-env.d.ts"));
  const unmatched = new Set(code);
  const lines = [];
  for (const { file, sources } of pages) {
    const hits = code.filter((p) => sources.some((key) => p === key || p.startsWith(`${key}/`)));
    if (!hits.length) continue;
    for (const path of hits) unmatched.delete(path);
    lines.push(`${changed.has(file) ? "已改动" : "待复核"} ${file} ← ${hits.length} 个关联文件`);
  }
  console.log("文档影响（提示，不表示正文已经核实）");
  console.log(lines.join("\n") || "没有命中已登记主题。");
  if (unmatched.size) {
    console.log(`未映射 ${unmatched.size} 个文件，若涉及新契约，请补充依据链接：`);
    for (const file of [...unmatched].slice(0, 12)) console.log(`  ${JSON.stringify(file)}`);
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode && mode !== "--sync" && mode !== "--impact") throw new Error(`Unknown option: ${mode}`);
const errors = [];
const topics = [];
const titles = new Map();
const bodies = new Map();
const files = readdirSync(resolve(root, "docs"), { recursive: true })
  .filter((p) => /\.md$/i.test(p))
  .map((p) => pathOf(`docs/${p}`))
  .sort();
const original = read(index);
const images = new Set();
// Keep new pages tied to durable subjects rather than a growing per-task archive.
const limits = { "docs/design": 15, "docs/subsystems": 27, "docs/operations": 8 };
for (const [folder, budget] of Object.entries(limits)) {
  if (files.filter((file) => dirname(file) === folder).length > budget)
    errors.push(`${folder}: review overlaps before exceeding ${budget} topics`);
}
if (files.filter((f) => !publicFolders.has(dirname(f))).length > 60)
  errors.push("docs: consolidate existing subjects before exceeding 60 pages");
for (const folder of ["history", "reviews", "architecture-notes", "screenshots"]) {
  if (existsSync(resolve(root, "docs", folder)))
    errors.push(`docs/${folder}: obsolete archive directory`);
}
if (
  original.match(regions)?.length !== 1 ||
  original.split("<!-- knowledge:start -->").length !== 2 ||
  original.split("<!-- knowledge:end -->").length !== 2
)
  errors.push(`${index}: expected one knowledge index region`);

for (const file of ["README.md", ...files]) {
  const raw = read(file);
  const { text, unclosed } = prose(file === index ? raw.replace(regions, "") : raw);
  const fail = (message) => errors.push(`${file}: ${message}`);
  const title = /^# (\S.*)$/m.exec(text)?.[1];
  if (!title || !raw.startsWith("# ") || (text.match(/^# /gm) ?? []).length !== 1)
    fail("start with one H1");
  if (unclosed) fail("unclosed code fence");
  if (/\uFFFD|閺傚洦|閸愭瑦/.test(text)) fail("check UTF-8 encoding");
  if (!groups.has(dirname(file)) && file !== "README.md") fail("unknown knowledge category");
  if (
    /\/(?:m\d+-review|task-.*|(?:notes|wip|tmp|code-review|completion|release-notes)-.*|history|delivery-plan|roadmap)\.md$/i.test(
      file,
    )
  )
    fail("one-off record: use Git or an issue");
  if (/^(?:#{1,3} |>[ ]*)(?:.*?\btask-\d+|.*?第\s*\d+\s*轮|写作用域：|本轮主题：)/m.test(text))
    fail("replace task history with a current contract");
  if (
    file.startsWith("docs/design/") &&
    /决策日期|状态：已定|退场|下架|弃用|第\s*\d+\s*轮|\bM\d{1,2}\b|实测时间[:：]|实测于|尚未开始|尚未实现|还没开始|决定稿/.test(
      text,
    )
  )
    fail("design pages describe current contracts, not milestones");
  if (/docs\/(history\/reviews|architecture-notes|screenshots)\/|\.\.\/history\//.test(text))
    fail("obsolete archive reference");
  const date = /最后核对：(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  if (date && Date.now() - Date.parse(date) > 90 * 86400000)
    console.warn(`${file}: review verification date ${date}`);
  const sources = new Set();
  const evidence = /^# .*\n\n> 依据：(.+)/.exec(text)?.[1] ?? "";
  const registered = new Set(links(evidence));
  for (const target of links(text)) {
    if (/^(?:https?:|mailto:)/i.test(target)) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      fail(`invalid URL ${target}`);
      continue;
    }
    const [path, anchor] = decoded.split("#");
    const local = path ? pathOf(`${dirname(file)}/${path}`) : file;
    if (local.startsWith("../") || !existsSync(resolve(root, local))) {
      fail(`broken link → ${target}`);
      continue;
    }
    if (local.startsWith("docs/data/"))
      fail(`local-only report; link to its generator instead → ${target}`);
    if (local.startsWith("docs/assets/screenshots/")) images.add(local);
    if (
      publicFolders.has(dirname(file)) &&
      !registered.has(target) &&
      !publicFolders.has(dirname(local))
    )
      fail(`business article links outside its library → ${target}`);
    if (anchor && local.endsWith(".md")) {
      const ids = prose(read(local))
        .text.split("\n")
        .filter((line) => /^#{1,6} /.test(line))
        .map((line) =>
          line
            .replace(/^#+ /, "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N} _-]/gu, "")
            .replaceAll(" ", "-"),
        );
      if (!ids.includes(anchor)) fail(`missing section → ${target}`);
    }
    if (sourceRoots.test(local) && registered.has(target)) sources.add(local);
  }
  if (file === index || file === "README.md") continue;
  if (!sources.size || sources.size !== registered.size)
    fail("missing > 依据： links to repository code or tests");
  if (titles.has(title)) fail(`duplicate title: ${titles.get(title)}`);
  titles.set(title, file);
  const body = text.replace(/^# .*$|^> 依据：.*$/gm, "").replace(/\s/g, "");
  if (!body) fail("empty topic");
  if (bodies.has(body)) fail(`duplicate content: ${bodies.get(body)}`);
  bodies.set(body, file);
  topics.push({ file, title, sources: [...sources] });
}
const screenshots = "docs/assets/screenshots";
if (existsSync(resolve(root, screenshots))) {
  for (const name of readdirSync(resolve(root, screenshots), { recursive: true })) {
    const file = pathOf(`${screenshots}/${name}`);
    if (/\.(?:png|jpe?g|webp|gif)$/i.test(file) && !images.has(file))
      errors.push(`${file}: screenshot not referenced by the knowledge base`);
  }
}
const expected = original.replace(regions, () => catalog(topics));
if (mode === "--impact") report(topics, changedPaths(args));
if (mode === "--sync" && !errors.length && expected !== original)
  writeFileSync(resolve(root, index), expected);
else if (expected !== original && mode !== "--impact")
  errors.push(`${index}: stale catalog; run pnpm docs:sync`);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    `docs check ok: ${topics.length} topics, ${new Set(topics.flatMap((p) => p.sources)).size} source links`,
  );
