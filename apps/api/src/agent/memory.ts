import { type Db, schema } from "@epoch/db";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

const table = schema.agentMemories;
export const recallLimit = 30;
const note = z.string().trim().min(1).max(300);
export const memoryEdit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), note }),
  z.object({ action: z.literal("edit"), id: z.uuid(), note }),
  z.object({ action: z.literal("delete"), id: z.uuid() }),
]);
export function memories(db: Db, owner: string, sessionId: string) {
  return db
    .select({ id: table.id, note: table.note, createdAt: table.createdAt })
    .from(table)
    .where(and(eq(table.userId, owner), eq(table.sessionId, sessionId)))
    .orderBy(desc(table.createdAt), desc(table.id));
}
export async function editMemory(
  db: Db,
  owner: string,
  sessionId: string,
  edit: z.infer<typeof memoryEdit>,
) {
  const fields = { id: table.id };
  if (edit.action === "add")
    return db
      .insert(table)
      .values({ userId: owner, sessionId, note: edit.note })
      .onConflictDoNothing()
      .returning(fields);
  const match = and(eq(table.sessionId, sessionId), eq(table.userId, owner), eq(table.id, edit.id));
  if (edit.action === "delete") return db.delete(table).where(match).returning(fields);
  return db
    .update(table)
    .set({ note: edit.note, createdAt: Date.now() })
    .where(match)
    .returning(fields);
}
