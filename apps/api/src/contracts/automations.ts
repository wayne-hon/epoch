import {
  AutomationConditionSchema,
  AutomationKindSchema,
  AutomationRunStatusSchema,
  AutomationScheduleSchema,
} from "@epoch/core";
import { z } from "zod";

/**
 * Wire contracts for agent automations.
 *
 * `schedule` / `condition` are nullable because a row keeps only the config for
 * its own `kind`; the route/service validates the pairing before persisting.
 */
export const AutomationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: AutomationKindSchema,
  enabled: z.boolean(),
  prompt: z.string(),
  presetId: z.string().nullable(),
  schedule: AutomationScheduleSchema.nullable(),
  condition: AutomationConditionSchema.nullable(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  sessionId: z.string().nullable(),
  lastSessionId: z.string().nullable(),
  lastStatus: AutomationRunStatusSchema.nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AutomationDto = z.infer<typeof AutomationSchema>;

export const AutomationListSchema = z.object({ automations: z.array(AutomationSchema) });

export const AutomationBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: AutomationKindSchema,
  enabled: z.boolean().optional(),
  prompt: z.string().trim().min(1).max(4000),
  sessionId: z.uuid().nullable().optional(),
  presetId: z.string().trim().min(1).max(128).nullable().optional(),
  schedule: AutomationScheduleSchema.nullable().optional(),
  condition: AutomationConditionSchema.nullable().optional(),
});
export type AutomationBody = z.infer<typeof AutomationBodySchema>;

export const AutomationParamsSchema = z.object({ id: z.uuid() });

export const AutomationRunResultSchema = z.object({
  automation: AutomationSchema,
  sessionId: z.uuid(),
});
