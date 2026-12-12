import { z } from "zod";

/**
 * HTTP contract for the batch realtime quote snapshot
 * (`GET /api/v1/quotes?symbols=600519.SH,000001.SZ`).
 *
 * One request answers up to twenty A-share symbols through the interface-layer
 * capability `quote.batch.cn` (currently Biying `cn.quote.batch_biying`, one
 * upstream request, 1s cache). The envelope follows the platform's degradable
 * block convention:
 *
 * ```text
 * { status: "ok",          data: { quotes, asOf, skipped? } }
 * { status: "unavailable", note }
 * ```
 *
 * - a malformed symbol list (non A-share shape, empty, or more than
 *   {@link QUOTE_BATCH_MAX_SYMBOLS} entries) is a **400** validation error;
 * - a missing credential or an upstream failure is **200 + `unavailable`**,
 *   never a 5xx — a quote widget degrades, it does not take the page down;
 * - `changePercent` is a **ratio** (`0.018855` = +1.89%), matching the rest of
 *   the platform; `volume` is 股 and `amount` is 元.
 */

/** Vendor cap on one batch call; also the public query cap. */
export const QUOTE_BATCH_MAX_SYMBOLS = 20;

/** `600519`, `600519.SH`, `000001.SZ` (A-share only; case-insensitive). */
const A_SHARE_SYMBOL = /^\d{6}(?:\.(?:SH|SZ|BJ))?$/i;

/**
 * Parse the comma-separated `symbols` query.
 *
 * Trims, upper-cases the exchange suffix, rejects empty/invalid entries and
 * enforces the 1–20 cap on the **sent** list (before de-duplication), then
 * de-duplicates preserving order. Throws with a caller-fixable message; the
 * route's zod schema turns that into the shared 400 envelope.
 */
export function parseQuoteSymbols(raw: string): string[] {
  const parts = raw.split(",").map((entry) => entry.trim());
  if (parts.some((entry) => entry.length === 0)) {
    throw new Error("symbols must not contain empty entries (e.g. a trailing comma)");
  }
  const entries = parts.map((entry) => entry.toUpperCase());
  if (entries.length === 0) {
    throw new Error("symbols must contain at least one A-share code (e.g. 600519.SH)");
  }
  if (entries.length > QUOTE_BATCH_MAX_SYMBOLS) {
    throw new Error(
      `symbols accepts at most ${QUOTE_BATCH_MAX_SYMBOLS} comma-separated codes per request`,
    );
  }
  for (const entry of entries) {
    if (!A_SHARE_SYMBOL.test(entry)) {
      throw new Error(
        `"${entry}" is not an A-share symbol (expected e.g. "600519.SH" or "000001.SZ")`,
      );
    }
  }
  return [...new Set(entries)];
}

/** `GET /api/v1/quotes` query: a comma-separated A-share symbol list. */
export const QuotesQuerySchema = z.object({
  symbols: z
    .string({ error: "symbols is required" })
    .trim()
    .min(1, "symbols must not be empty")
    .max(400, "symbols is too long")
    .superRefine((value, context) => {
      try {
        parseQuoteSymbols(value);
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "invalid symbols",
          path: ["symbols"],
        });
      }
    }),
});
export type QuotesQuery = z.infer<typeof QuotesQuerySchema>;

/**
 * One normalised quote row.
 *
 * Field names mirror the interface-layer payload (`prevClose`, `time`) so a
 * reader can trace a number back to the vendor row. `time` is the vendor's
 * snapshot clock as ISO-8601 with the `+08:00` exchange offset — the moment the
 * market printed the quote, not the request time.
 */
export const BatchQuoteSchema = z.object({
  symbol: z.string().min(1),
  price: z.number().nonnegative(),
  prevClose: z.number().nonnegative(),
  change: z.number(),
  /** Ratio vs previous close (`0.018855` = +1.89%). */
  changePercent: z.number(),
  open: z.number().nonnegative().optional(),
  high: z.number().nonnegative().optional(),
  low: z.number().nonnegative().optional(),
  /** Traded volume in 股. */
  volume: z.number().nonnegative(),
  /** Turnover in 元. */
  amount: z.number().nonnegative(),
  time: z.iso.datetime({ offset: true }),
});
export type BatchQuote = z.infer<typeof BatchQuoteSchema>;

/** `ok` payload: the quotes plus when the envelope was assembled. */
export const QuotesDataSchema = z.object({
  /** Only symbols the vendor actually quoted, re-ordered to the request order. */
  quotes: z.array(BatchQuoteSchema).max(QUOTE_BATCH_MAX_SYMBOLS),
  /** When this response envelope was assembled (server clock, ISO-8601 UTC). */
  asOf: z.iso.datetime({ offset: true }),
  /** Upstream rows with no usable quote (per-symbol vendor errors / bad rows). */
  skipped: z.number().int().nonnegative().optional(),
});
export type QuotesData = z.infer<typeof QuotesDataSchema>;

/** Degradable block returned by `GET /api/v1/quotes` (always HTTP 200). */
export const QuotesBlockSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: QuotesDataSchema.optional(),
  note: z.string().optional(),
});
export type QuotesBlock = z.infer<typeof QuotesBlockSchema>;
