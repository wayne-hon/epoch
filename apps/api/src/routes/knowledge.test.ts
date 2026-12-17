import type { Auth } from "@epoch/auth";
import { createDatabase, type DatabaseHandle, schema } from "@epoch/db";
import pino from "pino";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../app";
import { TtlCache } from "../lib/cache";
import { searchResearch } from "../services/knowledge";

let handle: DatabaseHandle;
const auth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const id = headers.get("cookie");
      return id
        ? {
            session: { id },
            user: {
              id,
              email: `${id}@example.test`,
              name: id,
              role: id === "admin" ? "approver" : "researcher",
            },
          }
        : null;
    },
  },
  handler: async () => new Response(null, { status: 404 }),
} as unknown as Auth;
const base = "/api/v1/knowledge";
function request(user: string, params: string | object) {
  const app = createApp({
    db: handle.db,
    auth,
    cache: new TtlCache(),
    logger: pino({ level: "silent" }),
    config: {
      version: "test",
      apiUrl: "http://localhost:4000",
      webOrigin: "http://localhost:3000",
      trustedOrigins: ["http://localhost:3000"],
    },
  });
  return app.request(base + (typeof params === "string" ? params : ""), {
    headers: { cookie: user, "content-type": "application/json" },
    ...(typeof params === "string" ? {} : { method: "POST", body: JSON.stringify(params) }),
  });
}
beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  await handle.db
    .insert(schema.users)
    .values(["alice", "bob", "admin"].map((id) => ({ id, name: id, email: `${id}@example.test` })));
});
afterAll(async () => handle.close());

it.each([
  ["短线 生存", "survival", "生存先于判断"],
  ["短线 穿越", "rotation", "只登记候选"],
  ["短线 预期差", "expectations", "事前基准"],
])("retrieves a usable method and public citation for %s", async (query, slug, excerpt) => {
  const [hit] = await searchResearch(handle.db, null, query);
  const id = `business/short-term-${slug}.md`;
  expect(hit?.url).toBe(`/knowledge?library=business&id=${encodeURIComponent(id)}`);
  expect(hit?.excerpt).toContain(excerpt);
  const response = await request("", `?library=business&id=${encodeURIComponent(id)}`);
  expect(response.status).toBe(200);
  const { article } = (await response.json()) as {
    article: { id: string; related: string[]; version: string; body: string };
  };
  expect(article).toMatchObject({ id, version: hit?.version, sources: [] });
  expect(article.related.filter((path) => path.startsWith("business/short-term-"))).toHaveLength(2);
  expect(article.body).not.toMatch(/web_download|\.mp4|apps\/api/);
});

it("keeps engineering content separate from the public catalog and model", async () => {
  const response = await request("", "?library=business&q=市场宽度");
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    article: { id: string; sources: string[]; related: string[] };
  };
  expect(body.article.id).toBe("business/breadth.md");
  expect(body.article.sources).toEqual([]);
  expect(body.article.related).toContain("business/screening.md");
  expect((await request("", "?library=engineering")).status).toBe(401);
  expect((await request("alice", "?library=engineering")).status).toBe(403);
  const code = await request("admin", "?library=engineering&q=service.ts");
  expect(code.status).toBe(200);
  expect(
    ((await code.json()) as { items: { id: string }[] }).items.some(
      (row: { id: string }) => row.id === "subsystems/agent-harness.md",
    ),
  ).toBe(true);
  expect((await request("alice", "?library=business&id=architecture.md")).status).toBe(404);
  expect(await searchResearch(handle.db, "admin", "agent-harness")).toEqual([]);
});
it("protects private notes, checks revisions and revokes future search", async () => {
  const draft = {
    title: "UniquePrivateResearch",
    body: "test evidence",
    evidence: "sample 2026",
    scope: "test only",
    searchable: false,
  };
  expect((await request("", { action: "create", draft })).status).toBe(401);
  const result = await request("alice", { action: "create", draft });
  expect(result.status).toBe(200);
  const { id } = (await result.json()) as { id: string };
  expect((await request("bob", `?library=business&id=${id}`)).status).toBe(404);
  const lookup = (who: string) => searchResearch(handle.db, who, draft.title);
  expect(await lookup("alice")).toEqual([]);
  const update = { action: "edit", id, revision: 1, draft: { ...draft, searchable: true } };
  expect((await request("bob", update)).status).toBe(409);
  expect((await request("alice", update)).status).toBe(200);
  expect((await request("alice", update)).status).toBe(409);
  expect(await lookup("alice")).toMatchObject([{ title: draft.title, version: "2" }]);
  expect(await lookup("bob")).toEqual([]);
  expect((await request("alice", { ...update, revision: 2, draft })).status).toBe(200);
  expect(await lookup("alice")).toEqual([]);
  expect((await request("bob", { action: "delete", id, revision: 3 })).status).toBe(409);
  expect((await request("alice", { action: "delete", id, revision: 3 })).status).toBe(200);
  expect((await request("alice", `?library=business&id=${id}`)).status).toBe(404);
});

it("keeps ungrounded drafts out of retrieval and enforces the short finding limit", async () => {
  const draft = { title: "draft", body: "Evidence pending", searchable: true };
  expect((await request("alice", { action: "create", draft })).status).toBe(400);
  expect(
    (
      await request("alice", {
        action: "create",
        draft: { ...draft, searchable: false, body: "x".repeat(1201) },
      })
    ).status,
  ).toBe(400);
  expect(
    (await request("alice", { action: "create", draft: { ...draft, searchable: false } })).status,
  ).toBe(200);
  expect(await searchResearch(handle.db, "alice", "Evidence pending")).toEqual([]);
});

it("rejects normalized duplicates even under concurrent saves, but permits reviewed counterexamples", async () => {
  const draft = {
    title: "涨幅",
    body: "观察样本中本期相对基准的涨幅是 ３％。",
    searchable: true,
    evidence: "样本A-202612",
    scope: "本期",
  };
  const create = (body: string, acknowledge?: string) =>
    request("alice", { action: "create", draft: { ...draft, body }, acknowledge });
  const responses = await Promise.all([
    create(draft.body),
    create("观察样本中本期相对基准的涨幅是 3%"),
  ]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const { id } = (await responses.find((r) => r.status === 200)!.json()) as { id: string };
  expect(await responses.find((r) => r.status === 409)!.json()).toMatchObject({
    error: { code: "DUPLICATE_CLAIM", details: { id } },
  });
  expect((await create(draft.body, id)).status).toBe(409);
  expect((await request("bob", { action: "create", draft })).status).toBe(200);
  const counter = "观察样本中本期相对基准的涨幅是 -3%";
  expect(
    await (
      await request("alice", {
        action: "create",
        draft: { ...draft, title: "不同标题", body: counter },
      })
    ).json(),
  ).toMatchObject({ error: { code: "SIMILAR_CLAIM", details: { id } } });
  expect((await create(counter, id)).status).toBe(200);
  expect(await searchResearch(handle.db, "alice", "样本A-202612")).toHaveLength(2);
});

it("revises supporting evidence in place and does not merge unrelated notes", async () => {
  const draft = {
    title: "Coverage",
    body: "The map only covers classified stocks",
    scope: "test universe",
    evidence: "sample one",
    searchable: true,
  };
  const create = await request("bob", { action: "create", draft });
  const { id } = (await create.json()) as { id: string };
  expect(create.status).toBe(200);
  const revised = await request("bob", {
    action: "edit",
    id,
    revision: 1,
    draft: { ...draft, evidence: "sample two" },
  });
  expect(await revised.json()).toEqual({ id });
  const hits = await searchResearch(handle.db, "bob", "classified stocks");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ version: "2", scope: draft.scope, evidence: "sample two" });
});
