import { randomUUID } from "node:crypto";
import type { Db } from "@epoch/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { JOB_DEFINITIONS } from "./definitions";

export const planInput = z
  .object({
    id: z.string().optional(),
    template: z.string(),
    enabled: z.boolean(),
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
    seconds: z.number().int().min(5).max(3600).optional(),
  })
  .strict();
export async function plans(db: Db) {
  const rows = await db.all<[string, string, number, string | null, number | null]>(
    sql`SELECT id,template,enabled,at,seconds FROM system_plans`,
  );
  return new Map(
    rows.map(([id, template, enabled, at, seconds]) => [
      id,
      { id, template, enabled: !!enabled, at, seconds },
    ]),
  );
}
export async function savePlan(db: Db, p: z.infer<typeof planInput>) {
  const id = p.id ?? randomUUID();
  await db.run(
    sql`INSERT INTO system_plans VALUES(${id},${p.template},${+p.enabled},${p.at ?? null},${p.seconds ?? null}) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,at=excluded.at,seconds=excluded.seconds`,
  );
  return id;
}
export function batchPlans(config: Awaited<ReturnType<typeof plans>>) {
  return JOB_DEFINITIONS.flatMap((d) =>
    [
      d.id,
      ...Array.from(config.values())
        .filter((p) => p.template === d.id && p.id !== d.id)
        .map((p) => p.id),
    ].map((id) => {
      const p = config.get(id);
      return {
        ...d,
        id,
        template: d.id,
        enabled: p?.enabled ?? true,
        schedule: { ...d.schedule, at: p?.at ?? d.schedule.at },
      };
    }),
  );
}
