import { liveSession } from "@epoch/core";
import {
  type Db,
  findInstrumentBySymbol,
  getFeaturedWatchlist,
  upsertAuctionBookSnapshots,
} from "@epoch/db";
import { marketData } from "../datasource/client";

/** Five-level book endpoint; during an auction 买一/卖一 sizes are the 未匹配余量. */
const DEPTH_ENDPOINT = "quote.depth.cn";
const SAMPLE_INTERVAL_MS = 5_000;
const SAMPLE_TIMEOUT_MS = 8_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;

export interface SampleWindow {
  kind: "open" | "close";
  /** Minutes since midnight (exchange-local). */
  startMinute: number;
  endMinute: number;
}

const WINDOWS: readonly SampleWindow[] = [
  { kind: "open", startMinute: 9 * 60 + 15, endMinute: 9 * 60 + 25 },
  { kind: "close", startMinute: 14 * 60 + 57, endMinute: 15 * 60 },
];

/** Which auction window (if any) covers `now`; weekends have none. */
export function sampleWindowAt(now: Date): SampleWindow | null {
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  if (!liveSession("cn", now).live) return null;
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  return (
    WINDOWS.find((window) => minute >= window.startMinute && minute < window.endMinute) ?? null
  );
}

/** `YYYY-MM-DD` in the exchange's fixed +08:00 clock. */
export function shanghaiDate(now: Date): string {
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, "0")}-${String(
    local.getUTCDate(),
  ).padStart(2, "0")}`;
}

interface Sizes {
  bid1Price: number | null;
  bid1Volume: number | null;
  ask1Price: number | null;
  ask1Volume: number | null;
}

/** Top-of-book prices/sizes from the normalized depth payload; never guessed. */
export function parseBookSizes(payload: unknown): Sizes {
  const record = payload as {
    bids?: Array<{ price?: unknown; volume?: unknown }>;
    asks?: Array<{ price?: unknown; volume?: unknown }>;
  };
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const bid = Array.isArray(record.bids) ? record.bids[0] : undefined;
  const ask = Array.isArray(record.asks) ? record.asks[0] : undefined;
  return {
    bid1Price: number(bid?.price),
    bid1Volume: number(bid?.volume),
    ask1Price: number(ask?.price),
    ask1Volume: number(ask?.volume),
  };
}

interface LogSink {
  info: (context: unknown, message: string) => void;
  warn: (context: unknown, message: string) => void;
}

interface SamplerOptions {
  db: Db;
  logger: LogSink;
  intervalMs?: number;
  observe?: <T>(work: () => Promise<T>, date: string) => Promise<T>;
  /** Extra symbols beyond the featured watchlist (comma list in env). */
  symbols?: readonly string[];
}

/**
 * 竞价盘口采样器：09:15–09:25 / 14:57–15:00 每 30 秒抓一次五档，写
 * `auction_book_snapshots`。逐笔只有匹配量，未匹配量只能这样实时取；历史从
 * 采样器上线后开始累积，没有采样就没有数据（UI 不补猜）。
 *
 * 只覆盖关注列表 + 显式配置的标的：全市场 × 每 5 秒会立刻超出日预算。
 */
export function startAuctionBookSampler(options: SamplerOptions): () => void {
  const intervalMs = options.intervalMs ?? SAMPLE_INTERVAL_MS;
  const extraSymbols = (options.symbols ?? [])
    .map((symbol) => symbol.trim().toUpperCase())
    .filter((symbol) => symbol.length > 0);
  let inFlight = false;
  let lastSampleAt = 0;

  const sample = async (window: SampleWindow): Promise<"skipped" | "ok"> => {
    const client = marketData;
    const featured = await getFeaturedWatchlist(options.db, "cn");
    const symbols = [...new Set([...(featured?.symbols ?? []), ...extraSymbols])];
    if (symbols.length === 0) return "skipped";
    const date = shanghaiDate(new Date());
    const samples: Array<{
      instrumentId: string;
      date: string;
      kind: "open" | "close";
      at: number;
      bid1Price: number | null;
      bid1Volume: number | null;
      ask1Price: number | null;
      ask1Volume: number | null;
    }> = [];
    for (const symbol of symbols) {
      try {
        const instrument = await findInstrumentBySymbol(options.db, symbol);
        if (instrument === null) continue;
        const run = await client.run(
          symbol.endsWith(".BJ") ? "quote.depth.bse.cn" : DEPTH_ENDPOINT,
          { symbol },
          { timeoutMs: SAMPLE_TIMEOUT_MS },
        );
        samples.push({
          instrumentId: instrument.id,
          date,
          kind: window.kind,
          at: Date.now(),
          ...parseBookSizes(run.data),
        });
      } catch (error) {
        options.logger.warn(
          {
            symbol,
            window: window.kind,
            error: error instanceof Error ? error.message : String(error),
          },
          "[auction-book] depth sample failed",
        );
      }
    }
    if (samples.length === 0) throw new Error("No auction samples returned");
    await upsertAuctionBookSnapshots(options.db, samples);
    options.logger.info({ window: window.kind, symbols: samples.length }, "[auction-book] sampled");
    return "ok";
  };

  const timer = setInterval(
    () => {
      const window = sampleWindowAt(new Date());
      if (window === null || inFlight) return;
      // The auction lasts 10 minutes; sample every intervalMs (default 10 s) so
      // the matching/unmatched shape is usable, not just 20 coarse steps.
      if (Date.now() - lastSampleAt < intervalMs - 500) return;
      inFlight = true;
      lastSampleAt = Date.now();
      void (
        options.observe
          ? options.observe(() => sample(window), shanghaiDate(new Date()))
          : sample(window)
      )
        .catch((error) => {
          options.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            "[auction-book] sample cycle failed",
          );
        })
        .finally(() => {
          inFlight = false;
        });
    },
    Math.min(intervalMs, 5_000),
  );
  timer.unref?.();
  return () => clearInterval(timer);
}
