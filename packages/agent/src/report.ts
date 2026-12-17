import { z } from "zod";

export const factorOptions = z.object({
  rank: z.enum(["relative", "volume", "breakout", "resilience"]).default("relative"),
  minVolumeRatio: z
    .number()
    .nonnegative()
    .optional()
    .describe("Last volume / mean of previous 20 bars, e.g. 1.5"),
  minReturn: z.number().optional().describe("Minimum 20-session return as a fraction"),
  maxLoss: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Max permitted peak-to-trough loss, e.g. 0.1"),
  aboveAverage: z.boolean().default(false),
  breakout: z.boolean().default(false).describe("Close above all previous 20 closes"),
  risingToday: z.boolean().default(false),
  limit: z.number().int().min(1).max(15).default(8),
  sector: z.string().trim().min(1).max(80).optional(),
});
const cell = z.union([z.string(), z.number(), z.null()]);
export const reportSchema = z.object({
  version: z.literal(1),
  source: z.string(),
  from: z.string(),
  to: z.string(),
  notice: z.string().max(800).optional(),
  incompleteWindows: z.boolean().optional(),
  comparison: z
    .object({
      filters: factorOptions.optional(),
      baseline: z.number().nullable(),
      tied: z.boolean(),
      excluded: z.object({
        short: z.number(),
        invalid: z.number(),
        stale: z.number(),
        misaligned: z.number(),
      }),
    })
    .optional(),
  blocks: z.array(
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("candles"),
        interval: z.enum(["1h", "1d", "1w", "1M"]),
        bars: z
          .array(
            z
              .object({
                time: z.string().min(1),
                open: z.number(),
                high: z.number(),
                low: z.number(),
                close: z.number(),
                volume: z.number().nonnegative(),
              })
              .refine(
                (b) => b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close),
              ),
          )
          .min(1)
          .max(300),
      }),
      z.object({
        kind: z.literal("series"),
        label: z.string(),
        values: z.array(z.number()).min(2).max(300),
      }),
      z.object({
        kind: z.literal("table"),
        topic: z.enum(["candidates", "industries"]).optional(),
        columns: z
          .array(
            z.object({
              label: z.string(),
              format: z.enum([
                "text",
                "number",
                "percent",
                "symbol",
                "multiple",
                "share",
                "points",
              ]),
            }),
          )
          .min(1),
        rows: z.array(z.array(cell)).max(30),
        total: z.number(),
        eligible: z.number(),
        matched: z.number(),
      }),
    ]),
  ),
});
export type Report = z.infer<typeof reportSchema>;
export type ReportTable = Extract<Report["blocks"][number], { kind: "table" }>;
