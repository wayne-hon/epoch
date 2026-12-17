import { claimSchema } from "@epoch/agent/knowledge";
import { removeNote } from "@epoch/db";
import { createRoute, z } from "@hono/zod-openapi";
import { HttpError, notFound, unauthorized } from "../lib/errors";
import { effectiveRole, enforceRole, roleAtLeast } from "../middleware/roles";
import { articles, saveClaim, search } from "../services/knowledge";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

const path = "/api/v1/knowledge";
const metadata = z.object({
  id: z.string(),
  title: z.string(),
  scope: z.string(),
  evidence: z.string(),
  group: z.string(),
  version: z.string(),
  revision: z.number().nullable(),
  updatedAt: z.number().nullable(),
  searchable: z.boolean(),
  related: z.array(z.string()),
  sources: z.array(z.string()),
});
const browse = createRoute({
  method: "get",
  path,
  tags: ["knowledge"],
  operationId: "browseKnowledge",
  summary: "Search a library and read an article",
  request: {
    query: z.object({
      library: z.enum(["engineering", "business"]),
      q: z.string().max(120).optional(),
      id: z.string().max(200).optional(),
    }),
  },
  responses: {
    200: jsonContent(
      z.object({
        canReadEngineering: z.boolean(),
        canWrite: z.boolean(),
        items: z.array(metadata.extend({ excerpt: z.string(), score: z.number() })),
        article: metadata.extend({ body: z.string() }).nullable(),
      }),
      "Knowledge results",
    ),
    401: errorContent("Authentication required"),
    403: errorContent("Access denied"),
    404: errorContent("Missing article"),
  },
});
const draft = claimSchema.extend({
  evidence: claimSchema.shape.evidence.default(""),
  scope: claimSchema.shape.scope.default(""),
  searchable: z.boolean(),
});
const acknowledge = z.uuid().optional();
const target = z.object({ id: z.uuid(), revision: z.number().int().positive() });
const edit = createRoute({
  method: "post",
  path,
  tags: ["knowledge"],
  operationId: "writeKnowledge",
  summary: "Manage a personal research note",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.discriminatedUnion("action", [
            z.object({ action: z.literal("create"), draft, acknowledge }),
            target.extend({ action: z.literal("edit"), draft, acknowledge }),
            target.extend({ action: z.literal("delete") }),
          ]),
        },
      },
    },
  },
  responses: {
    200: jsonContent(z.object({ id: z.string() }), "Changed note"),
    401: errorContent("Authentication required"),
    409: errorContent("Note unavailable or changed"),
  },
});
export function registerKnowledgeRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(browse, async (c) => {
      const { library, q, id } = c.req.valid("query");
      const user = c.get("user");
      if (library === "engineering") await enforceRole(c, "approver");
      const docs = await articles(c.get("db"), library, user?.id ?? null);
      const items = search(docs, q ?? "");
      const article = docs.find((d) => d.id === (id ?? items[0]?.id)) ?? null;
      if (id && !article) throw notFound("Knowledge article not found");
      c.header("Cache-Control", "private, no-store");
      return c.json(
        {
          items,
          article,
          canReadEngineering: !c.get("auth") || roleAtLeast(effectiveRole(user), "approver"),
          canWrite: !!user,
        },
        200,
      );
    })
    .openapi(edit, async (c) => {
      const owner = c.get("user")?.id;
      if (!owner) throw unauthorized();
      const command = c.req.valid("json");
      const db = c.get("db");
      const result =
        command.action === "delete"
          ? await removeNote(db, owner, command.id, command.revision)
          : await saveClaim(db, owner, command);
      if (!result)
        throw new HttpError(
          409,
          "NOTE_CONFLICT",
          "Note unavailable or changed. Reload before editing.",
        );
      return c.json(result, 200);
    });
}
