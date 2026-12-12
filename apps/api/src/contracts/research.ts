import {
  CreateExperimentInputSchema,
  CreateGateRecordInputSchema,
  CreateHypothesisInputSchema,
  CreateTrialInputSchema,
  ExperimentSchema,
  GateRecordSchema,
  HypothesisSchema,
  HypothesisStatusSchema,
  TrialSchema,
} from "@epoch/core";
import { z } from "zod";

/** Candle source for a validation run; omitted means stored history (`db`). */
export const ValidationDataSourceSchema = z.enum(["db", "datasource"]);

export const ValidationRequestSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  fastPeriods: z.array(z.number().int().min(2).max(200)).min(1).max(8).default([5, 10, 20, 30]),
  slowPeriods: z.array(z.number().int().min(3).max(400)).min(1).max(8).default([20, 30, 50, 60]),
  folds: z.number().int().min(3).max(10).default(6),
  capital: z.number().positive().max(1_000_000_000).default(1_000_000),
  calibrate: z.boolean().default(true),
  /**
   * Optional candle source. `db` (default) validates stored history; `datasource`
   * reads A-share daily bars through the interface layer and reports them as
   * non-PIT. Backward compatible: existing callers send no field.
   */
  dataSource: ValidationDataSourceSchema.optional(),
  /**
   * Point-in-time cut-off (`YYYY-MM-DD`). When present, only rows observable by
   * the close of that UTC day are used (`ts` **and** `ingestedAt` bounded), and
   * `dataQuality.pointInTime` becomes a measurement: true only when a registered
   * snapshot exists for that day and no bar in the window was ingested later.
   * Omitted means "latest stored history", i.e. the pre-existing behaviour.
   */
  asOf: z.iso.date().optional(),
});

/** The snapshot a report was validated against, echoed back for auditability. */
export const ValidationSnapshotRefSchema = z.object({
  asOf: z.iso.date(),
  /** Lowercase hex sha256 of the sorted frozen universe. */
  universeHash: z.string().regex(/^[0-9a-f]{64}$/),
  barCount: z.number().int().nonnegative(),
});

/**
 * The report body is intentionally `unknown` for OpenAPI: the full shape is a
 * deep recursive object owned by `@epoch/quant`. Clients import
 * `ValidationReport` for compile-time typing.
 */
export const ValidationResponseSchema = z.object({
  report: z.unknown(),
  /** Present only when the run was pinned to an as-of day with a snapshot. */
  snapshot: ValidationSnapshotRefSchema.optional(),
});

/* -------------------------------------------------------------------------- */
/* Point-in-time snapshots                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A frozen universe record. `universeHash` is the content address: the sha256
 * of the sorted symbol list, so re-registering the same universe on the same
 * day deduplicates instead of minting a second "discovery".
 */
export const DataSnapshotSchema = z.object({
  id: z.uuid(),
  /** Trading day the frozen universe is valid for, `YYYY-MM-DD` (UTC). */
  asOf: z.iso.date(),
  universeHash: z.string().regex(/^[0-9a-f]{64}$/),
  symbolsCount: z.number().int().nonnegative(),
  /** Daily bars at or before `asOf` for the frozen universe (coverage evidence). */
  barCount: z.number().int().nonnegative(),
  symbols: z.array(z.string().min(1)),
  note: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});

export const CreateSnapshotBodySchema = z.object({
  /** Trading day to freeze; normally the day whose close just passed. */
  asOf: z.iso.date(),
  /**
   * Universe to freeze. Omitted means every `cn` equity instrument in the
   * store, which is the universe the validation page targets.
   */
  symbols: z.array(z.string().trim().min(1).max(32)).min(1).max(5_000).optional(),
  note: z.string().trim().max(500).optional(),
});

export const SnapshotResponseSchema = z.object({
  snapshot: DataSnapshotSchema,
  /** True when this request inserted the row, false when it deduplicated. */
  created: z.boolean(),
});

export const SnapshotListQuerySchema = z.object({
  /** Filter to one trading day; omitted lists every day, newest first. */
  asOf: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const SnapshotListResponseSchema = z.object({
  snapshots: z.array(DataSnapshotSchema),
});

export const ExperimentListQuerySchema = z.object({
  hypothesisId: z.uuid().optional(),
});

export const HypothesisListQuerySchema = z.object({
  status: HypothesisStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const HypothesisStatusUpdateSchema = z.object({
  status: HypothesisStatusSchema,
});

export const HypothesisListResponseSchema = z.object({
  hypotheses: z.array(HypothesisSchema),
});

export const HypothesisResponseSchema = z.object({
  hypothesis: HypothesisSchema,
});

export const ExperimentListResponseSchema = z.object({
  experiments: z.array(ExperimentSchema),
});

export const ExperimentResponseSchema = z.object({
  experiment: ExperimentSchema,
});

export const ExperimentDetailResponseSchema = z.object({
  experiment: ExperimentSchema,
  trials: z.array(TrialSchema),
  gates: z.array(GateRecordSchema),
  trialCount: z.number().int().nonnegative(),
});

export const TrialResponseSchema = z.object({
  trial: TrialSchema,
  trialCount: z.number().int().nonnegative(),
});

export const ExperimentValidationResponseSchema = z.object({
  report: z.unknown(),
  trial: TrialSchema,
  trialCount: z.number().int().nonnegative(),
});

export const GateResponseSchema = z.object({
  gate: GateRecordSchema,
});

/** Request bodies reuse the core contracts verbatim, minus path-derived ids. */
export const CreateHypothesisBodySchema = CreateHypothesisInputSchema;
export const CreateExperimentBodySchema = CreateExperimentInputSchema;
export const CreateTrialBodySchema = CreateTrialInputSchema;
export const CreateGateBodySchema = CreateGateRecordInputSchema.omit({ experimentId: true });
