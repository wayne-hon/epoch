import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isoDateToDay, type PackCodec } from "@epoch/core/data-packs";
import type { PackInterval } from "./write";

/**
 * CLI surface of `packs:build`: usage text, flag parsing, validation, input
 * normalisation (symbols / market / limit) and output-directory resolution.
 * Pure — no I/O — apart from printing `USAGE` on `--help`.
 */

export const USAGE = `Usage: pnpm packs:build -- --symbol <code> [--symbol <code>...] --from <YYYY-MM-DD> --to <YYYY-MM-DD> [options]
       pnpm packs:build -- --universe <market> --from <YYYY-MM-DD> --to <YYYY-MM-DD> [options]
       pnpm packs:build -- --universe <market> --kind daily --date <YYYY-MM-DD> [options]

Build .epochpack files (columnar day bars) plus their .json manifests from SQLite.

Modes (choose one):
  --symbol, -s    One pack for the given symbol(s); repeat the flag (or use commas).
  --universe      One pack per instrument of a market; symbols without bars are
                  skipped and listed in the run summary + manifest sidecar.
  --kind daily    One market snapshot pack: every instrument's bar for --date.
                  Requires --universe and --date; writes
                  daily-<market>-<date>.epochpack (v2 EPOCHD day-major: one
                  shared symbol table, global columns, no per-symbol chunks).

Options:
  --universe      Market to sweep: cn | us | hk | crypto.
  --kind          symbol | universe | daily (default: symbol with --symbol,
                  universe with --universe).
  --from          First bar date (inclusive), YYYY-MM-DD.
  --to            Last bar date (inclusive), YYYY-MM-DD.
  --date          Snapshot day for --kind daily, YYYY-MM-DD (from = to = date).
  --out           Output directory (default: <repo>/data/packs).
  --interval      Bar interval; only "1d" is supported (default: 1d).
  --codec         Compression: zstd | gzip | none (default: zstd).
  --level         Compression level (default: 19 for zstd, 6 for gzip).
  --limit         Debug: only consider the first N instruments (sorted by symbol).
  --help, -h      Show this help.

Output per run:
  <out>/<packId>.epochpack   binary pack, content-addressed by sha256
  <out>/<packId>.json        manifest sidecar (sha256, bytes, rowCount, symbols, from/to, asOf, ...)
  <out>/universe-<market>-1d-<from>_<to>.manifest.json
                             (universe mode only) per-symbol index + skipped list
`;

/** Build modes handled by the CLI. */
export type BuildMode = "symbol" | "universe" | "daily";

interface CliBaseOptions {
  outDir: string;
  interval: PackInterval;
  codec: PackCodec;
  level?: number;
}

export type CliOptions =
  | (CliBaseOptions & { mode: "symbol"; symbols: string[]; from: string; to: string })
  | (CliBaseOptions & {
      mode: "universe";
      market: string;
      from: string;
      to: string;
      limit?: number;
    })
  | (CliBaseOptions & { mode: "daily"; market: string; date: string; limit?: number });

export function parseCli(argv: readonly string[]): CliOptions | null {
  const args = [...argv];
  // `pnpm packs:build -- --symbol …` forwards the `--` separator verbatim.
  if (args[0] === "--") args.shift();

  const { values } = parseArgs({
    args,
    options: {
      symbol: { type: "string", short: "s", multiple: true },
      universe: { type: "string" },
      kind: { type: "string" },
      date: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      out: { type: "string" },
      interval: { type: "string", default: "1d" },
      codec: { type: "string", default: "zstd" },
      level: { type: "string" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(USAGE);
    return null;
  }

  if (values.interval !== "1d") {
    throw new Error(`--interval only supports "1d" (daily bars); got "${values.interval}".`);
  }

  const codec = parseCodec(values.codec);
  const level = parseLevel(values.level);
  const limit = parseLimitArg(values.limit);
  const symbols = values.symbol ?? [];
  const market = values.universe === undefined ? null : normalizeMarket(values.universe);

  const kind = values.kind?.trim().toLowerCase();
  if (kind !== undefined && kind !== "symbol" && kind !== "universe" && kind !== "daily") {
    throw new Error(`--kind must be symbol, universe or daily; got "${values.kind}".`);
  }
  const mode: BuildMode = kind ?? (market === null ? "symbol" : "universe");

  if (symbols.length > 0 && market !== null) {
    throw new Error("--symbol and --universe are mutually exclusive; pick one mode.");
  }
  if (values.date !== undefined && mode !== "daily") {
    throw new Error("--date is only valid with --kind daily.");
  }
  if (limit !== undefined && mode === "symbol") {
    throw new Error("--limit is only valid with --universe or --kind daily.");
  }

  if (mode === "symbol") {
    if (market !== null) {
      throw new Error("--kind symbol takes --symbol; drop --universe.");
    }
    if (symbols.length === 0) {
      throw new Error("--symbol is required, e.g. --symbol 600519.SH.");
    }
    const from = requireDateArg("from", values.from);
    const to = requireDateArg("to", values.to);
    if (isoDateToDay(from) > isoDateToDay(to)) {
      throw new Error(`--from (${from}) must not be after --to (${to}).`);
    }
    return {
      mode,
      symbols,
      from,
      to,
      // Relative paths resolve against the repository root, matching DATABASE_URL.
      outDir: resolveOutDir(values.out),
      interval: "1d",
      codec,
      level,
    };
  }

  if (market === null) {
    throw new Error(`--kind ${mode} requires --universe <market>, e.g. --universe cn.`);
  }

  if (mode === "universe") {
    const from = requireDateArg("from", values.from);
    const to = requireDateArg("to", values.to);
    if (isoDateToDay(from) > isoDateToDay(to)) {
      throw new Error(`--from (${from}) must not be after --to (${to}).`);
    }
    return {
      mode,
      market,
      from,
      to,
      limit,
      outDir: resolveOutDir(values.out),
      interval: "1d",
      codec,
      level,
    };
  }

  const date = requireDateArg("date", values.date);
  if (values.from !== undefined || values.to !== undefined) {
    throw new Error("--kind daily takes --date, not --from/--to.");
  }
  return {
    mode,
    market,
    date,
    limit,
    outDir: resolveOutDir(values.out),
    interval: "1d",
    codec,
    level,
  };
}

export function normalizeSymbols(input: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of input) {
    for (const part of raw.split(",")) {
      const symbol = part.trim().toUpperCase();
      if (symbol) seen.add(symbol);
    }
  }
  return [...seen].sort();
}

export function normalizeMarket(value: string): string {
  const market = value.trim().toLowerCase();
  if (market.length === 0) {
    throw new Error("a market is required, e.g. --universe cn");
  }
  return market;
}

export function normalizeLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--limit must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function parseCodec(value: string | undefined): PackCodec {
  const codec = value ?? "zstd";
  if (codec !== "zstd" && codec !== "gzip" && codec !== "none") {
    throw new Error(`--codec must be zstd, gzip or none; got "${codec}".`);
  }
  return codec;
}

function parseLevel(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const level = Number(value);
  if (!Number.isInteger(level) || level < 0) {
    throw new Error(`--level must be a non-negative integer, got "${value}".`);
  }
  return level;
}

function parseLimitArg(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`--limit must be a positive integer, got "${value}".`);
  }
  return limit;
}

export function requireDateArg(name: string, value: string | undefined): string {
  if (!value) throw new Error(`--${name} is required, e.g. --${name} 2018-01-01.`);
  const date = value.trim();
  isoDateToDay(date); // throws PackFormatError("ERR_PACK_INPUT") on malformed dates
  return date;
}

function findRepositoryRoot(start: string): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(resolve(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return resolve(start);
    directory = parent;
  }
}

function resolveOutDir(raw: string | undefined): string {
  const value = raw?.trim() || join("data", "packs");
  return isAbsolute(value) ? value : resolve(findRepositoryRoot(process.cwd()), value);
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}
