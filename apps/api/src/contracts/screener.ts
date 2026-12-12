import { z } from "zod";

/**
 * HTTP contract for the stock screener (`POST /api/v1/screener/query`).
 *
 * The contract is deliberately **closed**: the filterable fields and operators
 * are enums, so an unknown field is the shared 400 validation envelope instead
 * of a silently ignored condition. The executable filter semantics live in
 * `services/screener.ts`; this file only describes the wire shapes.
 *
 * A row is a *partial* market snapshot: every metric is optional because the
 * source may not print it. **A missing field never participates in a condition**
 * — it is not treated as 0 or as a match. That rule is what keeps a `pe < 20`
 * screen from claiming "unprofitable" for a stock whose P/E was simply not
 * printed, and it is why the response reports `fieldsAvailable`.
 *
 * Units follow the platform convention: `changePercent`, `turnoverRate`,
 * `amplitude`, `pct60`, `pctYtd` are **ratios** (`0.0321` = 3.21%), `price` /
 * `marketCap` / `floatMarketCap` / `amount` are CNY, `volume` is 股 and
 * `volumeRatio` is a multiple (量比, `2.1` = 2.1×).
 */

/** Every filterable/sortable field of a screener row. */
export const SCREENER_FIELDS = [
  "symbol",
  "name",
  "industry",
  "board",
  "price",
  "changePercent",
  "amount",
  "volume",
  "turnoverRate",
  "pe",
  "pb",
  "marketCap",
  "floatMarketCap",
  "volumeRatio",
  "amplitude",
  "pct60",
  "pctYtd",
] as const;
export type ScreenerField = (typeof SCREENER_FIELDS)[number];

export const ScreenerFieldSchema = z.enum(SCREENER_FIELDS);

/** Numeric metrics: only these accept `gt/gte/lt/lte/between` and numeric `in`. */
export const SCREENER_NUMERIC_FIELDS = [
  "price",
  "changePercent",
  "amount",
  "volume",
  "turnoverRate",
  "pe",
  "pb",
  "marketCap",
  "floatMarketCap",
  "volumeRatio",
  "amplitude",
  "pct60",
  "pctYtd",
] as const;
export type ScreenerNumericField = (typeof SCREENER_NUMERIC_FIELDS)[number];

/** Text fields: only these accept `contains`. */
export const SCREENER_TEXT_FIELDS = ["symbol", "name", "industry", "board"] as const;
export type ScreenerTextField = (typeof SCREENER_TEXT_FIELDS)[number];

const NUMERIC_FIELD_SET = new Set<string>(SCREENER_NUMERIC_FIELDS);
const TEXT_FIELD_SET = new Set<string>(SCREENER_TEXT_FIELDS);

/** True when `field` is a numeric metric. */
export function isScreenerNumericField(field: ScreenerField): boolean {
  return NUMERIC_FIELD_SET.has(field);
}

/** True when `field` is a text field. */
export function isScreenerTextField(field: ScreenerField): boolean {
  return TEXT_FIELD_SET.has(field);
}

/**
 * Filter operators.
 *
 * - `gt/gte/lt/lte/between` — numeric fields only; `between` is **inclusive**
 *   (`value ≤ x ≤ value2`);
 * - `eq` — exact value (number for numeric fields, string for text fields);
 * - `in` — membership in a non-empty list (numbers or strings, matching the
 *   field type);
 * - `contains` — case-insensitive substring match; text fields only.
 */
export const SCREENER_OPS = ["gt", "gte", "lt", "lte", "between", "eq", "in", "contains"] as const;
export type ScreenerOp = (typeof SCREENER_OPS)[number];
export const ScreenerOpSchema = z.enum(SCREENER_OPS);

/** Public cap on one request's filter count (keeps the unindexed scan bounded). */
export const SCREENER_MAX_FILTERS = 20;
/** Public cap on returned rows; `total`/`matched` always cover the whole universe. */
export const SCREENER_MAX_LIMIT = 200;
export const SCREENER_DEFAULT_LIMIT = 50;

/** One scalar filter operand. */
const FilterValueSchema = z.union([
  z.number(),
  z.string().trim().min(1).max(64),
  z.array(z.union([z.number(), z.string().trim().min(1).max(64)])),
]);

/**
 * One condition.
 *
 * The cross-field rules are enforced here (not left to the engine) so a bad
 * combination is a 400 envelope: `between` needs a numeric `value2` with
 * `value ≤ value2`; `value2` is rejected for every other operator; range
 * operators require a numeric field; `contains` requires a text field and a
 * string; `in` requires a non-empty list of the field's own type.
 */
export const ScreenerFilterSchema = z
  .object({
    field: ScreenerFieldSchema,
    op: ScreenerOpSchema,
    value: FilterValueSchema,
    value2: z.number().optional(),
  })
  .superRefine((filter, context) => {
    const numeric = isScreenerNumericField(filter.field);
    const text = isScreenerTextField(filter.field);
    const issue = (message: string, path: "op" | "value" | "value2") =>
      context.addIssue({ code: "custom", message, path: [path] });

    if (filter.op !== "between" && filter.value2 !== undefined) {
      issue("value2 is only accepted with op=between", "value2");
    }

    switch (filter.op) {
      case "gt":
      case "gte":
      case "lt":
      case "lte":
      case "between": {
        if (!numeric) {
          issue(
            `field "${filter.field}" does not support ${filter.op} (numeric fields only)`,
            "op",
          );
          return;
        }
        if (typeof filter.value !== "number" || !Number.isFinite(filter.value)) {
          issue(`${filter.op} requires a numeric value`, "value");
        }
        if (filter.op !== "between") return;
        if (typeof filter.value2 !== "number" || !Number.isFinite(filter.value2)) {
          issue("between requires a numeric value2 (the inclusive upper bound)", "value2");
          return;
        }
        if (typeof filter.value === "number" && filter.value > filter.value2) {
          issue("between requires value <= value2", "value");
        }
        return;
      }
      case "contains": {
        if (!text) {
          issue(`field "${filter.field}" does not support contains (text fields only)`, "op");
          return;
        }
        if (typeof filter.value !== "string") {
          issue("contains requires a string value", "value");
        }
        return;
      }
      case "in": {
        if (!Array.isArray(filter.value)) {
          issue("in requires an array value", "value");
          return;
        }
        if (filter.value.length === 0) {
          issue("in requires a non-empty array", "value");
          return;
        }
        const bad = filter.value.some((entry) =>
          numeric ? typeof entry !== "number" : typeof entry !== "string",
        );
        if (bad) {
          issue(
            numeric
              ? "in on a numeric field requires an array of numbers"
              : "in on a text field requires an array of strings",
            "value",
          );
        }
        return;
      }
      case "eq": {
        if (numeric && typeof filter.value !== "number") {
          issue("eq on a numeric field requires a number", "value");
        }
        if (text && typeof filter.value !== "string") {
          issue("eq on a text field requires a string", "value");
        }
      }
    }
  });
export type ScreenerFilter = z.infer<typeof ScreenerFilterSchema>;

/** Sort direction of the returned rows (missing values always sort last). */
export const ScreenerSortSchema = z.object({
  field: ScreenerFieldSchema,
  dir: z.enum(["asc", "desc"]).default("desc"),
});
export type ScreenerSort = z.infer<typeof ScreenerSortSchema>;

/**
 * Universe selector.
 *
 * - `cn` — the whole A-share market as the snapshot prints it;
 * - `industry:<name>` — instruments classified into that industry (the
 *   industry table is local, so only tracked instruments are classified);
 * - `watchlist` — the signed-in user's watchlists, or the featured list for
 *   anonymous callers.
 */
export const SCREENER_UNIVERSE_PREFIX = "industry:";
export const ScreenerUniverseSchema = z
  .string()
  .trim()
  .min(1, "universe must not be empty")
  .max(64, "universe is too long")
  .default("cn")
  .superRefine((value, context) => {
    if (value === "cn" || value === "watchlist") return;
    if (value.startsWith(SCREENER_UNIVERSE_PREFIX)) {
      if (value.slice(SCREENER_UNIVERSE_PREFIX.length).trim().length === 0) {
        context.addIssue({
          code: "custom",
          message: 'industry universe requires a name (e.g. "industry:白酒")',
          path: ["universe"],
        });
      }
      return;
    }
    context.addIssue({
      code: "custom",
      message: 'universe must be "cn", "watchlist" or "industry:<name>"',
      path: ["universe"],
    });
  });
export type ScreenerUniverse = z.infer<typeof ScreenerUniverseSchema>;

/** Parsed universe; the route/service never string-splits on its own. */
export type ParsedScreenerUniverse =
  | { kind: "cn" }
  | { kind: "watchlist" }
  | { kind: "industry"; industry: string };

/**
 * Parse a validated universe string.
 *
 * Throws on an unparsable value; the schema above already turns that into the
 * shared 400, so this is a programming-error guard for direct callers.
 */
export function parseScreenerUniverse(universe: string): ParsedScreenerUniverse {
  const trimmed = universe.trim();
  if (trimmed === "cn") return { kind: "cn" };
  if (trimmed === "watchlist") return { kind: "watchlist" };
  if (trimmed.startsWith(SCREENER_UNIVERSE_PREFIX)) {
    const industry = trimmed.slice(SCREENER_UNIVERSE_PREFIX.length).trim();
    if (industry.length > 0) return { kind: "industry", industry };
  }
  throw new Error(`Invalid screener universe "${universe}"`);
}

/** `POST /api/v1/screener/query` body. */
export const ScreenerQuerySchema = z.object({
  filters: z.array(ScreenerFilterSchema).max(SCREENER_MAX_FILTERS).default([]),
  sort: ScreenerSortSchema.optional(),
  limit: z.number().int().min(1).max(SCREENER_MAX_LIMIT).default(SCREENER_DEFAULT_LIMIT),
  universe: ScreenerUniverseSchema,
});
export type ScreenerQuery = z.infer<typeof ScreenerQuerySchema>;

/**
 * One screener row.
 *
 * Every metric is optional: the live snapshot omits a cell the vendor did not
 * print, and the stored fallback cannot supply the vendor-only metrics at all.
 * `symbol` is the only guaranteed field; `name`/`industry`/`board` are present
 * only for instruments the local store tracks.
 */
export const ScreenerRowSchema = z.object({
  symbol: z.string().min(1),
  /** Display name from the local `instruments` table; untracked snapshot rows omit it. */
  name: z.string().min(1).optional(),
  /** Industry from `instrument_industries`; omitted when unclassified/untracked. */
  industry: z.string().min(1).optional(),
  /** Board from `instruments.board` (e.g. 主板/创业板/科创板). */
  board: z.string().min(1).optional(),
  /** Latest price (CNY). */
  price: z.number().positive().optional(),
  /** Change vs previous close as a ratio (`0.0321` = +3.21%). */
  changePercent: z.number().optional(),
  /** Turnover in 元. */
  amount: z.number().nonnegative().optional(),
  /** Traded volume in 股. */
  volume: z.number().nonnegative().optional(),
  /** Turnover rate as a ratio (`0.0321` = 3.21%). */
  turnoverRate: z.number().nonnegative().optional(),
  /** Dynamic P/E; vendor-defined and can be negative. */
  pe: z.number().optional(),
  /** Price/book; can be negative. */
  pb: z.number().optional(),
  /** Total market capitalisation in 元. */
  marketCap: z.number().nonnegative().optional(),
  /** Free-float market capitalisation in 元. */
  floatMarketCap: z.number().nonnegative().optional(),
  /** 量比 (volume ratio), a multiple. */
  volumeRatio: z.number().nonnegative().optional(),
  /** Session amplitude as a ratio (`0.05` = 5%). */
  amplitude: z.number().nonnegative().optional(),
  /** 60-session change as a ratio. */
  pct60: z.number().optional(),
  /** Year-to-date change as a ratio. */
  pctYtd: z.number().optional(),
});
export type ScreenerRow = z.infer<typeof ScreenerRowSchema>;

/** Successful payload: the truncated rows plus the full-universe accounting. */
export const ScreenerDataSchema = z.object({
  rows: z.array(ScreenerRowSchema).max(SCREENER_MAX_LIMIT),
  /** Universe size **before** filtering (the denominator of `matched`). */
  total: z.number().int().nonnegative(),
  /** Rows that satisfy every filter; `rows` may be fewer because of `limit`. */
  matched: z.number().int().nonnegative(),
  /** Universe the request selected, echoed as sent. */
  universe: z.string().min(1),
  /**
   * Freshest data instant behind the rows: the vendor print clock (ISO-8601,
   * `+08:00`) for `source: "live"`, or the newest stored bar date
   * (`YYYY-MM-DD`) for `source: "stored"` — never the request clock.
   */
  asOf: z.string().min(1),
  /** `live` = whole-market vendor snapshot; `stored` = stored daily closes. */
  source: z.enum(["live", "stored"]),
  /** Whitelisted fields that carry at least one value in the built universe. */
  fieldsAvailable: z.array(ScreenerFieldSchema),
});
export type ScreenerData = z.infer<typeof ScreenerDataSchema>;

/** Degradable block: HTTP 200 always; malformed bodies are the shared 400. */
export const ScreenerResponseSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  data: ScreenerDataSchema.optional(),
  note: z.string().optional(),
});
export type ScreenerResponse = z.infer<typeof ScreenerResponseSchema>;
