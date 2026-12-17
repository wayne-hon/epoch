import { and, desc, eq, ne, sql } from "drizzle-orm";
import { knowledgeNotes as notes } from "../schema/knowledge";
import type { Db } from "../types";

export function listNotes(db: Db, owner: string, agent = false) {
  return db
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.owner, owner),
        agent
          ? and(eq(notes.searchable, true), ne(notes.evidence, ""), ne(notes.scope, ""))
          : undefined,
      ),
    )
    .orderBy(desc(notes.updatedAt), notes.id);
}

type Draft = Pick<
  typeof notes.$inferSelect,
  "title" | "body" | "searchable" | "scope" | "evidence" | "fingerprint"
>;
export async function writeNote(
  db: Db,
  owner: string,
  draft: Draft,
  target?: { id: string; revision: number },
) {
  const result = target
    ? await db
        .update(notes)
        .set({ ...draft, revision: sql`${notes.revision}+1`, updatedAt: Date.now() })
        .where(
          and(eq(notes.owner, owner), eq(notes.id, target.id), eq(notes.revision, target.revision)),
        )
        .returning({ id: notes.id })
    : await db
        .insert(notes)
        .values({ ...draft, owner })
        .onConflictDoNothing({ target: [notes.owner, notes.fingerprint] })
        .returning({ id: notes.id });
  return result[0];
}
export async function removeNote(db: Db, owner: string, id: string, revision: number) {
  const [row] = await db
    .delete(notes)
    .where(and(eq(notes.owner, owner), eq(notes.id, id), eq(notes.revision, revision)))
    .returning({ id: notes.id });
  return row;
}
