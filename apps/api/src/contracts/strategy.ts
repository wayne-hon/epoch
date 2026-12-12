import { z } from "zod";

/**
 * Strategy-lifecycle HTTP contracts.
 *
 * The lifecycle ladder is `draft → probation → active → weighted`; any
 * non-terminal state may `retired`, and `retired` is terminal. The graveyard is
 * separate from the lifecycle: it records *why* a strategy died, once per
 * `(strategyId, reasonCode)`.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const StrategyStateSchema = z.enum(["draft", "probation", "active", "weighted", "retired"]);

/** Cause of death recorded in the graveyard. */
export const GraveyardReasonSchema = z.enum(["data", "logic", "cost", "luck"]);

export const StrategyLifecycleSchema = z.object({
  strategyId: z.string().min(1).max(200),
  state: StrategyStateSchema,
  /** Monotonic transition counter; 1 when the strategy is created. */
  version: z.number().int().positive(),
  reason: z.string().nullable(),
  updatedAt: IsoDateTimeSchema,
});

export const GraveyardEntrySchema = z.object({
  strategyId: z.string().min(1).max(200),
  reasonCode: GraveyardReasonSchema,
  /** What convinced us — a post-mortem note, experiment ids, metrics, … */
  evidence: z.string().min(1),
  retiredAt: IsoDateTimeSchema,
});

export const StrategyParamsSchema = z.object({
  id: z.string().trim().min(1).max(200),
});

export const StrategyTransitionBodySchema = z.object({
  to: StrategyStateSchema,
  reason: z.string().trim().max(2_000).nullable().default(null),
});

export const StrategyTransitionResponseSchema = z.object({
  strategy: StrategyLifecycleSchema,
  /** True when this transition registered the strategy (first move to `draft`). */
  created: z.boolean(),
});

export const StrategyResponseSchema = z.object({
  strategy: StrategyLifecycleSchema,
});

export const BuryStrategyBodySchema = z.object({
  reasonCode: GraveyardReasonSchema,
  evidence: z.string().trim().min(1).max(4_000),
});

export const BuryStrategyResponseSchema = z.object({
  burial: GraveyardEntrySchema,
  /** True when this request inserted the burial, false when it deduplicated. */
  created: z.boolean(),
});

export const GraveyardListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const GraveyardListResponseSchema = z.object({
  burials: z.array(GraveyardEntrySchema),
});
