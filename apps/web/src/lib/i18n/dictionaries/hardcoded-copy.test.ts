import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Guard against hard-coded copy creeping back into the components.
 *
 * Every user-visible string lives in the dictionaries, so a Chinese literal — or
 * an English sentence written straight into JSX — means someone bypassed `t()`.
 * Comments are documentation, not copy, so they are stripped first. The two
 * allow-listed files carry data that is deliberately not translated (language
 * endonyms and the API's own Chinese gate-check labels, which are mapped onto
 * dictionary keys), and brand names are proper nouns, not copy.
 */
const COMPONENTS = fileURLToPath(new URL("../../../components/", import.meta.url));

const ALLOWED: Record<string, string> = {
  "layout/preferences-menu.tsx": "language endonyms are shown in their own script",
  "paper/format.ts": "maps the API's Chinese gate-check labels onto dictionary keys",
};

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** Proper nouns: rendered as-is in every locale. */
const BRAND = /^(?:Epoch|EPOCH|Epoch Analyst|Epoch Demo)$/;

/** Text between a tag close and the next tag open: `>copy<`, never `{expr}`. */
const JSX_TEXT = />([^<>{}]+)</g;

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".test.ts")) files.push(full);
  }
  return files;
}

/** Drops block comments, then full-line `//` comments. */
function stripComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => (/^\s*\/\//.test(line) ? "" : line))
    .join("\n");
}

describe("hard-coded copy", () => {
  it("keeps Chinese literals out of components", () => {
    const violations: string[] = [];

    for (const file of walk(COMPONENTS)) {
      const relativePath = relative(COMPONENTS, file).replaceAll("\\", "/");
      if (ALLOWED[relativePath]) continue;

      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (CJK.test(line)) violations.push(`${relativePath}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(violations, `hard-coded copy found:\n${violations.join("\n")}`).toEqual([]);
  });

  it("keeps English sentences out of JSX text nodes", () => {
    const violations: string[] = [];

    for (const file of walk(COMPONENTS)) {
      const relativePath = relative(COMPONENTS, file).replaceAll("\\", "/");
      if (!relativePath.endsWith(".tsx") || ALLOWED[relativePath]) continue;

      const lines = stripComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(JSX_TEXT)) {
          const text = match[1]?.trim() ?? "";
          if (!/[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(text)) continue;
          if (BRAND.test(text)) continue;
          violations.push(`${relativePath}:${index + 1}: ${text}`);
        }
      });
    }

    expect(violations, `hard-coded JSX copy found:\n${violations.join("\n")}`).toEqual([]);
  });
});
