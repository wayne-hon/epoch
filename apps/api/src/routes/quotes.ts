import {
  createDatasourceClient,
  DatasourceError,
  registerBuiltinEndpoints,
} from "@epoch/datasource";
import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  BatchQuoteSchema,
  type IndexQuote,
  IndexQuoteSchema,
  IndexQuotesBlockSchema,
  IndexQuotesQuerySchema,
  parseIndexSymbols,
  parseQuoteSymbols,
  QuotesBlockSchema,
  QuotesQuerySchema,
} from "../contracts";
import { errorContent, jsonContent } from "./shared";
import type { ApiApp, Schema } from "./types";

/**
 * Batch realtime quote snapshot (`GET /api/v1/quotes`).
 *
 * One request answers 1–20 A-share symbols through the interface-layer
 * capability `quote.batch.cn` — currently Biying `cn.quote.batch_biying`
 * (`/hsrl/ssjy_more`, **one upstream call for the whole batch**, 1s cache on the
 * endpoint plus in-flight coalescing, `Cache-Control: no-store` on the response).
 *
 * Failure policy mirrors the other symbol-page blocks:
 *
 * - a bad symbol list (>20 codes, non-A-share shape, empty) is a **400** from
 *   the query schema — the caller can fix it;
 * - a missing credential or an upstream failure is a **200 `unavailable`** with
 *   a diagnostic note (never a 5xx): the quote widget degrades, the page stays
 *   up. A partially answered batch stays `ok` with the quotes that did arrive
 *   and a `skipped` count for the rows the vendor could not answer (e.g. an
 *   index code such as `000300.SH`, which is not a stock).
 */

/** Interface-layer capability for the multi-symbol snapshot (Biying today). */
const QUOTE_BATCH_CAPABILITY = "quote.batch.cn";
/** Per-upstream deadline: a degraded block renders instead of hanging. */
const QUOTE_TIMEOUT_MS = 5_000;

/**
 * The slice of `DatasourceClient` this module needs.
 *
 * Declared structurally like `services/instrument-profile.ts` and
 * `routes/market.ts`, so route tests inject a fake client and never touch the
 * network while a real `DatasourceClient` satisfies it without adaptation.
 */
export interface QuotesDatasourceClient {
  run(
    id: string,
    params?: Record<string, unknown>,
    options?: { cache?: boolean; timeoutMs?: number },
  ): Promise<{ data: unknown }>;
}

let defaultClient: QuotesDatasourceClient | null = null;

/**
 * Process-wide interface-layer client.
 *
 * `registerBuiltinEndpoints()` is idempotent (it only adds missing ids), so this
 * lazy fallback is safe next to the datasource routes that register the same
 * catalog at import time.
 */
export function resolveQuotesDatasourceClient(): QuotesDatasourceClient {
  if (defaultClient === null) {
    registerBuiltinEndpoints();
    defaultClient = createDatasourceClient();
  }
  return defaultClient;
}

/** Test seam. `null` restores the lazy process-wide client. */
export function configureQuotesDatasourceClient(
  client: QuotesDatasourceClient | null = null,
): void {
  defaultClient = client;
}

/** Normalised datasource payload; the API re-validates it defensively. */
const BatchPayloadSchema = z.object({
  quotes: z.array(BatchQuoteSchema),
  skipped: z.number().int().nonnegative().optional(),
});

/** Diagnostic note for a degraded block; never leaks URLs or the licence. */
function failureNote(error: unknown): string {
  if (error instanceof DatasourceError) {
    // An unconfigured capability resolves to an empty/excluded chain; name the
    // configuration knob instead of leaking the internal resolution message.
    if (error.code === "blocked_endpoint" || error.code === "unknown_endpoint") {
      return "Realtime quotes are unavailable: no quote source is configured (set BY_API_KEY to enable the Biying batch feed).";
    }
    return `Realtime quotes unavailable (${error.code}).`;
  }
  return "Realtime quotes unavailable.";
}

/**
 * Load one batch and shape it as a degradable block.
 *
 * The interface layer owns the single upstream request, the 1s cache, the host
 * throttle and the vendor mapping; this loader only re-validates the normalised
 * payload, re-orders quote rows to the caller's symbol order and converts a
 * failure into `{ status: "unavailable", note }`.
 */
async function loadQuotes(symbols: string[]): Promise<z.infer<typeof QuotesBlockSchema>> {
  try {
    const run = await resolveQuotesDatasourceClient().run(
      QUOTE_BATCH_CAPABILITY,
      { symbols },
      { timeoutMs: QUOTE_TIMEOUT_MS },
    );
    const parsed = BatchPayloadSchema.safeParse(run.data);
    if (!parsed.success) {
      return { status: "unavailable", note: "Quote batch payload failed validation." };
    }

    // The vendor returns rows in its own order; the caller asked for a specific
    // list, so present the quotes in that same order.
    const bySymbol = new Map(parsed.data.quotes.map((quote) => [quote.symbol, quote]));
    const quotes = symbols
      .map((symbol) => bySymbol.get(symbol))
      .filter((quote): quote is NonNullable<typeof quote> => quote !== undefined);

    const skipped = parsed.data.skipped;
    if (quotes.length === 0) {
      return {
        status: "unavailable",
        note:
          "No quote was returned for the requested symbols" +
          (skipped === undefined ? "" : ` (${skipped} upstream row(s) unusable)`) +
          "; the batch feed covers Shanghai/Shenzhen stocks only.",
      };
    }

    return {
      status: "ok",
      data: {
        quotes,
        asOf: new Date().toISOString(),
        ...(skipped === undefined ? {} : { skipped }),
      },
      ...(skipped === undefined
        ? {}
        : {
            note: `${skipped} requested symbol(s) had no usable quote upstream (index or delisted codes are not covered by the batch feed).`,
          }),
    };
  } catch (error) {
    return { status: "unavailable", note: failureNote(error) };
  }
}

const quotesRoute = createRoute({
  method: "get",
  path: "/api/v1/quotes",
  tags: ["instruments"],
  summary: "Batch realtime quote snapshot for 1–20 A-share symbols",
  description:
    'One realtime snapshot for a comma-separated list of 1–20 A-share symbols (e.g. `?symbols=600519.SH,000001.SZ`) from the interface layer capability `quote.batch.cn` (currently Biying `cn.quote.batch_biying`, `/hsrl/ssjy_more`): the whole batch is **one upstream request** and the interface layer caches it for 1s, so a page polling several symbols does not multiply traffic. `data.quotes` carries `symbol`, `price`, `prevClose`, `change`, `changePercent` (ratio), `open`/`high`/`low` (omitted when the vendor has no usable cell), `volume` in 股, `amount` in 元 and `time` (vendor snapshot clock, ISO-8601 with the `+08:00` exchange offset); quotes are ordered like the requested symbols. `data.asOf` is when this envelope was assembled and `data.skipped` counts requested symbols the vendor had no quote for (e.g. index codes). More than 20 codes, an empty list or a non-A-share symbol is a 400; a missing `BY_API_KEY` or an upstream failure returns 200 with `status: "unavailable"` and a note (never a 5xx). `Cache-Control: no-store` — the freshness contract is the 1s interface cache, not a browser cache.',
  operationId: "listQuotes",
  request: { query: QuotesQuerySchema },
  responses: {
    200: jsonContent(QuotesBlockSchema, "Batch quote block (degradable)"),
    400: errorContent("Invalid symbols list"),
  },
});

/* ------------------------------------------------------------------ */
/* Realtime index snapshot (`GET /api/v1/index/quotes`)                */
/* ------------------------------------------------------------------ */

/**
 * Interface-layer capability for the realtime A-share index snapshot.
 *
 * Unlike the stock batch feed this capability has **no batch upstream**: the
 * licensed primary (`cn.index.quote_biying`, 2s TTL) answers one index per
 * request, so the route fans out one call per symbol and collects the answers.
 * With a licence it heads `index.quote.cn`; its declared spare is the certified
 * Tencent line feed, whose rows carry price fields but no print clock.
 */
const INDEX_QUOTE_CAPABILITY = "index.quote.cn";
/** Per-upstream deadline: one slow index must not hang the whole strip. */
const INDEX_QUOTE_TIMEOUT_MS = 5_000;

/**
 * Loose shape of one capability payload.
 *
 * The normalised primary payload already carries `change`/`changePercent`, but
 * a declared fallback (Tencent) prints only price/prevClose/open/high/low, so
 * the route derives the signed change when the vendor omitted it instead of
 * discarding an otherwise usable row.
 */
const IndexSourceRowSchema = z.object({
  price: z.number().nonnegative(),
  // Both the licensed primary and the declared spare print a previous close.
  prevClose: z.number().nonnegative(),
  change: z.number().optional(),
  changePercent: z.number().optional(),
  open: z.number().nonnegative().optional(),
  high: z.number().nonnegative().optional(),
  low: z.number().nonnegative().optional(),
  volume: z.number().nonnegative().optional(),
  amount: z.number().nonnegative().optional(),
  time: z.iso.datetime({ offset: true }).optional(),
});

/** One normalised capability row → the public quote contract (or `undefined`). */
function toIndexQuote(
  row: z.infer<typeof IndexSourceRowSchema>,
  symbol: string,
): IndexQuote | undefined {
  const prevClose = row.prevClose;
  const change = row.change ?? row.price - prevClose;
  const changePercent = row.changePercent ?? (prevClose > 0 ? change / prevClose : 0);
  return IndexQuoteSchema.parse({
    symbol,
    price: row.price,
    prevClose,
    change,
    changePercent,
    ...(row.open === undefined ? {} : { open: row.open }),
    ...(row.high === undefined ? {} : { high: row.high }),
    ...(row.low === undefined ? {} : { low: row.low }),
    ...(row.volume === undefined ? {} : { volume: row.volume }),
    ...(row.amount === undefined ? {} : { amount: row.amount }),
    ...(row.time === undefined ? {} : { time: row.time }),
  });
}

/** Freshest print instant across rows, or the assembly clock when none prints one. */
function freshestPrint(quotes: readonly IndexQuote[]): string {
  let freshest: number | null = null;
  for (const quote of quotes) {
    if (quote.time === undefined) continue;
    const parsed = Date.parse(quote.time);
    if (Number.isFinite(parsed) && (freshest === null || parsed > freshest)) freshest = parsed;
  }
  return new Date(freshest ?? Date.now()).toISOString();
}

/**
 * Load one snapshot per symbol and shape it as a degradable block.
 *
 * Per-symbol failures never fail the request: the answered rows stay `ok` and
 * `skipped` counts the rest (a vendor can drop one index, and the interface
 * layer may fall back per call). A block with no rows at all is `unavailable`
 * with a note — never a 5xx and never a fabricated quote.
 */
async function loadIndexQuotes(symbols: string[]): Promise<z.infer<typeof IndexQuotesBlockSchema>> {
  const client = resolveQuotesDatasourceClient();
  const quotes: IndexQuote[] = [];
  let skipped = 0;

  for (const symbol of symbols) {
    try {
      const run = await client.run(
        INDEX_QUOTE_CAPABILITY,
        { symbol },
        { timeoutMs: INDEX_QUOTE_TIMEOUT_MS },
      );
      const parsed = IndexSourceRowSchema.safeParse(run.data);
      const quote = parsed.success ? toIndexQuote(parsed.data, symbol) : undefined;
      if (quote === undefined) {
        skipped += 1;
        continue;
      }
      quotes.push(quote);
    } catch {
      skipped += 1;
    }
  }

  if (quotes.length === 0) {
    return {
      status: "unavailable",
      note: "No index quote was returned for the requested symbols; the realtime index feed needs a configured licence (BY_API_KEY) or a reachable spare source.",
    };
  }

  return {
    status: "ok",
    data: {
      quotes,
      asOf: freshestPrint(quotes),
      ...(skipped === 0 ? {} : { skipped }),
    },
    ...(skipped === 0
      ? {}
      : {
          note: `${skipped} requested index symbol(s) had no usable quote from the interface layer.`,
        }),
  };
}

const indexQuotesRoute = createRoute({
  method: "get",
  path: "/api/v1/index/quotes",
  tags: ["instruments"],
  summary: "Realtime index snapshot for 1–10 A-share indices",
  description:
    'One realtime snapshot for a comma-separated list of 1–10 A-share index codes (e.g. `?symbols=000001.SH,399001.SZ,399006.SZ`) from the interface layer capability `index.quote.cn`. There is **no batch upstream**: the route issues one capability call per symbol (licensed primary `cn.index.quote_biying`, 2s TTL, `/hsindex/real/time`; declared spare: the certified Tencent line feed), so a 10-symbol call costs 10 interface calls. `data.quotes` carries `symbol`, `price`, `prevClose`, `change`, `changePercent` (ratio), `open`/`high`/`low`, `volume` in 股, `amount` in 元 and, when the answered source prints a clock, `time` (ISO-8601 with the `+08:00` exchange offset — a row without it is a cached snapshot, not a live print). Quotes keep the requested symbol order. `data.asOf` is the freshest print instant across the answered rows, falling back to the assembly clock only when no row carries one; `data.skipped` counts requested symbols that could not be answered. Index codes must carry `.SH`/`.SZ` (a bare code is ambiguous and is a 400), more than 10 codes is a 400, and a full failure is 200 + `status: "unavailable"` with a note (never a 5xx). `Cache-Control: no-store` — the freshness contract is the interface-layer 2s cache.',
  operationId: "listIndexQuotes",
  request: { query: IndexQuotesQuerySchema },
  responses: {
    200: jsonContent(IndexQuotesBlockSchema, "Index quote block (degradable)"),
    400: errorContent("Invalid symbols list"),
  },
});

export function registerQuoteRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  return app
    .openapi(quotesRoute, async (c) => {
      const { symbols: raw } = c.req.valid("query");
      // The query schema already applied the same parser; run it again to get the
      // canonical (trimmed/upper-cased/de-duplicated) symbol list for the call.
      const symbols = parseQuoteSymbols(raw);
      // Realtime data: the browser cache must never serve it, and the interface
      // layer still owns the ≤1s freshness window.
      c.header("cache-control", "no-store");
      return c.json(await loadQuotes(symbols), 200);
    })
    .openapi(indexQuotesRoute, async (c) => {
      const { symbols: raw } = c.req.valid("query");
      const symbols = parseIndexSymbols(raw);
      // Same `no-store` rule as `/quotes`: freshness belongs to the interface
      // layer, not to a browser/proxy cache.
      c.header("cache-control", "no-store");
      return c.json(await loadIndexQuotes(symbols), 200);
    });
}
