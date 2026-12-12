import { z } from "zod";

/**
 * Reproducibility-registry HTTP contracts.
 *
 * A registration is an immutable content address: `configHash` is the sha256 of
 * the canonical configuration, `dataAsOf` is the latest bar date the run could
 * see, and `seed` closes the random-number question. `(configHash, dataAsOf,
 * seed)` is unique, so posting the same triple twice returns the original entry
 * (`created: false`) rather than minting a second discovery.
 *
 * `configHash` is normally derived by the server (the field is optional in the
 * request); external runners may send the hash they computed themselves.
 */

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** Arbitrary JSON object stored in a JSON column. */
export const JsonObjectSchema = z.record(z.string(), z.unknown());

export const RegistryEntrySchema = z.object({
  id: z.uuid(),
  /** Caller-minted run identity (e.g. `trial:<uuid>`); unique. */
  runId: z.string().min(1).max(200),
  hypothesisId: z.uuid().nullable(),
  experimentId: z.uuid().nullable(),
  /** Engine/code version that produced the run. */
  codeVersion: z.string().min(1).max(120),
  /** Lowercase hex sha256 of the canonical configuration document. */
  configHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** Data cut-off, `YYYY-MM-DD`. */
  dataAsOf: z.iso.date(),
  universeSnapshot: JsonObjectSchema,
  /** RNG seed; 0 for deterministic engines. */
  seed: z.number().int(),
  config: JsonObjectSchema,
  createdAt: IsoDateTimeSchema,
});

export const RegistryEntryResponseSchema = z.object({
  entry: RegistryEntrySchema,
  /** True when this request inserted the row, false when it deduplicated. */
  created: z.boolean(),
});

export const RegistryListQuerySchema = z.object({
  experimentId: z.uuid().optional(),
  hypothesisId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const RegistryListResponseSchema = z.object({
  entries: z.array(RegistryEntrySchema),
});

export const RegisterExperimentBodySchema = z.object({
  runId: z.string().trim().min(1).max(200),
  hypothesisId: z.uuid().nullable().default(null),
  experimentId: z.uuid().nullable().default(null),
  codeVersion: z.string().trim().min(1).max(120),
  /** Data cut-off; `YYYY-MM-DD` (the latest bar date the run may see). */
  dataAsOf: z.iso.date(),
  universeSnapshot: JsonObjectSchema.default({}),
  seed: z.number().int().default(0),
  config: JsonObjectSchema,
  /** Pre-computed content hash; derived from `config` when omitted. */
  configHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
});
