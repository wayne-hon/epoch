import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { type Claim, grounded } from "@epoch/agent/knowledge";
import { type Db, listNotes, writeNote } from "@epoch/db";
import categories from "../../../../config/knowledge.json" with { type: "json" };
import { HttpError } from "../lib/errors";

export type Library = "engineering" | "business";
export interface Article {
  id: string;
  title: string;
  body: string;
  group: string;
  scope: string;
  evidence: string;
  version: string;
  updatedAt: number | null;
  revision: number | null;
  searchable: boolean;
  sources: string[];
  related: string[];
}
const root = fileURLToPath(new URL("../../../../docs/", import.meta.url));

const cache = new Map<string, { stamp: string; article: Article }>();

// Enumerate only published Markdown; identifiers from HTTP never become file paths.
async function published(folder: string) {
  const dir = root + folder;
  const entries = await readdir(dir, { withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md")
      .map(async (entry) => {
        const path = posix.join(folder, entry.name);
        const file = root + path;
        const meta = await stat(file);
        const stamp = `${meta.mtimeMs}:${meta.size}`;
        const cached = cache.get(path);
        if (cached?.stamp === stamp) return cached.article;
        const raw = (await readFile(file, "utf8")).replaceAll("\r\n", "\n");
        const [, title, evidence, body] = /^# (.+)\n\n> 依据：(.+)\n+([\s\S]*)$/.exec(raw) ?? [];
        if (!title || !body || !evidence) throw new Error(`Invalid knowledge article: ${path}`);
        const sources =
          folder === "business"
            ? []
            : [...evidence.matchAll(/\]\(([^)]+)\)/g)].map((m) =>
                posix.normalize(posix.join("docs", folder, m[1]!)),
              );
        const related = [
          ...new Set(
            [...body.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)].map((m) =>
              posix.normalize(posix.join(folder, m[1]!)),
            ),
          ),
        ];
        const article: Article = {
          id: path,
          title,
          body,
          group: folder || "root",
          scope: "",
          evidence: "",
          sources,
          related,
          version: createHash("sha256").update(raw).digest("hex").slice(0, 12),
          updatedAt: null,
          revision: null,
          searchable: true,
        };
        cache.set(path, { stamp, article });
        return article;
      }),
  );
}

export async function articles(
  db: Db,
  library: Library,
  owner: string | null,
  agent = false,
): Promise<Article[]> {
  const dirs = categories.filter((category) => category.library === library);
  const docs = (await Promise.all(dirs.map(({ folder }) => published(folder)))).flat();
  const ids = new Set(docs.map((doc) => doc.id));
  const result = docs
    .map((doc) => ({ ...doc, related: doc.related.filter((id) => ids.has(id) && id !== doc.id) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (library !== "business" || !owner) return result;
  const notes = await listNotes(db, owner, agent);
  return [
    ...notes.map(({ owner: _, fingerprint: __, ...note }) => ({
      ...note,
      group: "personal",
      searchable: note.searchable && grounded(note),
      sources: [],
      related: [],
      version: String(note.revision),
    })),
    ...result,
  ];
}

export function search(docs: Article[], query: string) {
  const terms = [...new Set(query.toLowerCase().trim().split(/\s+/).filter(Boolean))];
  return docs
    .flatMap(({ body, ...doc }) => {
      const title = doc.title.toLowerCase(),
        text = body.toLowerCase(),
        refs = [doc.id, doc.evidence, doc.scope, ...doc.sources].join(" ").toLowerCase();
      let score = 0,
        offset = -1;
      for (const term of terms) {
        const i = text.indexOf(term);
        if (title.includes(term)) score += 8;
        else if (
          refs.includes(term) ||
          doc.sources.some((path) => term.startsWith(`${path.toLowerCase()}/`))
        )
          score += 4;
        else if (i >= 0) score++;
        else return [];
        // A broad title qualifier (e.g. 短线) must not displace the definition
        // of a more specific term. Prefer the earliest body hit, independent of word order.
        if (i >= 0 && (offset < 0 || i < offset)) offset = i;
      }
      const start = Math.max(0, offset - 46);
      return [
        {
          ...doc,
          score,
          excerpt: body
            .slice(start, start + 240)
            .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
            .replace(/[*#`|]+/g, " ")
            .replace(/\s+/g, " ")
            .trim(),
        },
      ];
    })
    .sort((a, b) => b.score - a.score);
}

export async function searchResearch(db: Db, owner: string | null, query: string) {
  const seen = new Set<string>();
  const docs = (await articles(db, "business", owner, true)).filter((doc) => {
    if (doc.revision === null) return true;
    const key = normalized(doc.body);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const hits = search(docs, query).slice(0, 5);
  return hits.map(({ id, title, excerpt, version, scope, evidence }) => ({
    scope,
    evidence,
    title,
    excerpt,
    version,
    url: `/knowledge?library=business&id=${encodeURIComponent(id)}`,
  }));
}

// Preserve signs, decimal points and dates. 3%, -3% and 0.3% are not the same claim.
function normalized(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[。.!！]+$/u, "");
}
function grams(text: string) {
  const pairs = new Set<string>();
  for (let i = 1; i < text.length; i++) pairs.add(text.slice(i - 1, i + 1));
  return pairs;
}
function overlap(left: Set<string>, b: string) {
  if (!left.size || b.length < 12) return 0;
  const right = grams(b);
  let common = 0;
  for (const pair of left) if (right.has(pair)) common++;
  return (2 * common) / (left.size + right.size);
}
type Change = { draft: Claim & { searchable: boolean }; acknowledge?: string } & (
  | { action: "create" }
  | { action: "edit"; id: string; revision: number }
);
export async function saveClaim(db: Db, owner: string, change: Change) {
  const { draft } = change;
  const key = normalized(draft.body);
  if (!key || (draft.searchable && !grounded(draft)))
    throw new HttpError(400, "BAD_REQUEST", "A reusable claim needs evidence and scope");
  const fingerprint = createHash("sha256").update(key).digest("hex");
  const target = change.action === "edit" ? change : undefined;
  const notes = await listNotes(db, owner);
  const current = notes.find((n) => n.id === target?.id);
  if (target && current?.revision !== target.revision) return undefined;
  const others = notes.filter((n) => n.id !== target?.id);
  function duplicate(note: (typeof notes)[number], exact: boolean): never {
    throw new HttpError(
      409,
      exact ? "DUPLICATE_CLAIM" : "SIMILAR_CLAIM",
      "Review the existing finding first",
      { id: note.id, title: note.title, revision: note.revision },
    );
  }
  const same = others.find(
    (n) => n.fingerprint === fingerprint || (!n.fingerprint && normalized(n.body) === key),
  );
  if (same) duplicate(same, true);
  if (
    !current ||
    normalized(current.body) !== key ||
    normalized(current.title) !== normalized(draft.title)
  ) {
    const pairs = key.length >= 12 ? grams(key) : new Set<string>();
    const title = normalized(draft.title);
    const similar = others.find(
      (n) => normalized(n.title) === title || overlap(pairs, normalized(n.body)) >= 0.82,
    );
    if (similar && change.acknowledge !== similar.id) duplicate(similar, false);
  }
  // A unique index arbitrates simultaneous writers after the advisory comparison.
  try {
    const result = await writeNote(db, owner, { ...draft, fingerprint }, target);
    if (result || target) return result;
  } catch (error) {
    const match = (await listNotes(db, owner)).find(
      (n) => n.id !== target?.id && n.fingerprint === fingerprint,
    );
    if (match) duplicate(match, true);
    throw error;
  }
  const match = (await listNotes(db, owner)).find((n) => n.fingerprint === fingerprint);
  if (match) duplicate(match, true);
  return undefined;
}
