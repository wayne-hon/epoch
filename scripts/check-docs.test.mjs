import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Exercise the CLI outside the checkout: generated output, links and budgets
// must use the script location, not a developer's cwd or drive letter.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "epoch-docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => writeFileSync(join(root, file), text);
  const read = (file) => readFileSync(join(root, file), "utf8");
  for (const dir of [
    "config",
    "scripts",
    "docs/business",
    "docs/design",
    "docs/data",
    "docs/assets/screenshots",
    "apps/sample",
  ])
    mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(
    new URL("../config/knowledge.json", import.meta.url),
    join(root, "config/knowledge.json"),
  );
  const script = join(root, "scripts/check-docs.mjs");
  copyFileSync(new URL("check-docs.mjs", import.meta.url), script);
  write("README.md", "# Repo\n\n[Entry](docs/README.md)\n");
  write(
    "docs/README.md",
    "# Index\n\nHuman text\n\n<!-- knowledge:start -->\n<!-- knowledge:end -->\n",
  );
  const topic =
    "# Example\n\n> 依据：[Source](../../apps/sample)\n\n## Contract\n\n[Again](../../apps/sample)\n\n```md\n# Test\n[Ignored](missing)\n```\n";
  write("docs/design/example.md", topic);
  const run = (...args) => {
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [script, ...args], {
      cwd: join(root, "apps"),
      encoding: "utf8",
    });
    if (error) throw error;
    return { status, output: stdout + stderr };
  };
  return { read, write, run, topic };
}

test("sync preserves prose, fixes drift and is idempotent", (t) => {
  const { read, run } = fixture(t);
  assert.match(run().output, /stale catalog/);
  const result = run("--sync");
  assert.equal(result.status, 0, result.output);
  const index = read("docs/README.md");
  assert.match(index, /Human text/);
  assert.match(index, /\[Example\]\(design\/example.md\)/);
  assert.equal(run("--sync").status, 0);
  assert.equal(read("docs/README.md"), index);
  assert.equal(run().status, 0);
});
test("impact matches a directory boundary, not a prefix", (t) => {
  const { run } = fixture(t);
  const result = run("--impact", "sample/new.ts", "sample-old/new.ts");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /example.md ← 1/);
  assert.match(result.output, /sample-old/);
});
test("broken evidence, duplicate content, missing sections and task logs block sync", (t) => {
  const { read, write, run, topic } = fixture(t);
  const before = read("docs/README.md");
  write("docs/design/copy.md", topic.replace("Example", "Copy"));
  write("docs/design/task-42.md", "# Task\n\n[Broken](missing.md)\n[Anchor](example.md#nope)\n");
  const result = run("--sync");
  assert.equal(result.status, 1);
  for (const issue of [
    "duplicate content",
    "one-off record",
    "missing section",
    "broken link",
    "missing > 依据",
  ])
    assert.ok(result.output.includes(issue), result.output);
  assert.equal(read("docs/README.md"), before);
});

test("local reports and unreferenced screenshots cannot silently accumulate", (t) => {
  const { write, run, topic } = fixture(t);
  write("docs/data/probe.json", "{}");
  write("docs/assets/screenshots/shot.png", "");
  write("docs/design/example.md", `${topic}\n[Report](../data/probe.json)\n`);
  const result = run("--sync");
  assert.equal(result.status, 1);
  assert.match(result.output, /local-only report/);
  assert.match(result.output, /screenshot not referenced/);
  write("docs/design/example.md", `${topic}\n![Shot](../assets/screenshots/shot.png)\n`);
  assert.equal(run("--sync").status, 0);
});

test("business references stay within the business library", (t) => {
  const { run, write } = fixture(t);
  write(
    "docs/business/item.md",
    "# Public\n\n> 依据：[Source](../../apps/sample)\n\n[Internal](../design/example.md)\n",
  );
  assert.match(run("--sync").output, /outside its library/);
});
