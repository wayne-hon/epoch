/**
 * Test helpers: build real `.epochpack` files with `@epoch/core/data-packs`
 * instead of mocking the format, so the install path exercises the actual
 * encoder/decoder contract.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type DailyBarInput,
  encodeDailyPack,
  encodePack,
  isoDateToDay,
  type PackBarInput,
  type PackCodec,
  packSha256,
} from "@epoch/core/data-packs";

export const MS_PER_DAY = 86_400_000;

export interface PackSymbolSpec {
  symbol: string;
  /** First bar's date, `YYYY-MM-DD` UTC. */
  startIso: string;
  count: number;
  /** Close price for a bar index; defaults to `10 + symbolId + barIndex / 100`. */
  price?: (barIndex: number) => number;
  /** Volume in lots (手) for a bar index; defaults to `1000 + barIndex`. */
  volume?: (barIndex: number) => number;
}

export interface BuiltPack {
  path: string;
  sha256: string;
  rowCount: number;
  buffer: Buffer;
}

export function makeTempDir(prefix = "epoch-local-db-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Writes a deterministic pack file into `dir` and returns its content address. */
export function buildPackFile(
  dir: string,
  fileName: string,
  symbols: readonly PackSymbolSpec[],
  options: { asOf?: string; codec?: PackCodec } = {},
): BuiltPack {
  const rows: PackBarInput[] = [];
  symbols.forEach((spec, symbolId) => {
    const startDay = isoDateToDay(spec.startIso);
    for (let index = 0; index < spec.count; index += 1) {
      const close = spec.price?.(index) ?? 10 + symbolId + index / 100;
      rows.push({
        symbolId,
        tsDay: startDay + index,
        open: close - 0.05,
        high: close + 0.1,
        low: close - 0.1,
        close,
        volume: spec.volume?.(index) ?? 1000 + index,
      });
    }
  });

  const buffer = encodePack(rows, {
    symbols: symbols.map((spec) => spec.symbol),
    asOf: options.asOf ?? null,
    codec: options.codec ?? "zstd",
  });
  const path = join(dir, fileName);
  writeFileSync(path, buffer);
  return { path, sha256: packSha256(buffer), rowCount: rows.length, buffer };
}

/** Writes the `<name>.json` sidecar `packs:build` produces next to a pack. */
export function writeSidecar(packPath: string, data: Record<string, unknown>): string {
  const sidecarPath = packPath.replace(/\.epochpack$/i, ".json");
  writeFileSync(sidecarPath, JSON.stringify(data, null, 2));
  return sidecarPath;
}

/** One instrument of a v2 day pack: a single bar, so `close` is the only price. */
export interface DailyPackSymbolSpec {
  symbol: string;
  close: number;
  open?: number;
  high?: number;
  low?: number;
  /** Volume in lots (手); defaults to `1000 + symbolId`. */
  volume?: number;
  prevClose?: number;
}

/**
 * Writes a v2 (`EPOCHD`) day-major daily pack into `dir` and returns its content
 * address. `day` is the single trading day every bar belongs to.
 */
export function buildDailyPackFile(
  dir: string,
  fileName: string,
  day: string,
  symbols: readonly DailyPackSymbolSpec[],
  options: {
    market?: string;
    asOf?: string;
    codec?: PackCodec;
    includePrevClose?: boolean;
  } = {},
): BuiltPack {
  const round2 = (value: number): number => Math.round(value * 100) / 100;
  const rows: DailyBarInput[] = symbols.map((spec, symbolId) => ({
    symbolId,
    tsDay: isoDateToDay(day),
    open: spec.open ?? spec.close,
    high: spec.high ?? round2(spec.close + 0.2),
    low: spec.low ?? round2(spec.close - 0.2),
    close: spec.close,
    volume: spec.volume ?? 1_000 + symbolId,
    ...(spec.prevClose === undefined ? {} : { prevClose: spec.prevClose }),
  }));

  const buffer = encodeDailyPack(rows, {
    symbols: symbols.map((spec) => spec.symbol),
    day,
    market: options.market,
    asOf: options.asOf ?? null,
    codec: options.codec ?? "zstd",
    includePrevClose: options.includePrevClose,
  });
  const path = join(dir, fileName);
  writeFileSync(path, buffer);
  return { path, sha256: packSha256(buffer), rowCount: rows.length, buffer };
}

/** Flips one byte of a copy of a pack and returns the new path. */
export function tamperPack(
  source: BuiltPack,
  dir: string,
  fileName: string,
  offset: number,
): string {
  const tampered = Buffer.from(source.buffer);
  const index = offset < 0 ? tampered.length + offset : offset;
  tampered[index] = (tampered[index] as number) ^ 0xff;
  const path = join(dir, fileName);
  writeFileSync(path, tampered);
  return path;
}

/** Epoch-day count → epoch-ms timestamp, matching what `installPack` writes. */
export function dayToMs(iso: string): number {
  return isoDateToDay(iso) * MS_PER_DAY;
}
