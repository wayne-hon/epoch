import { defineTool } from "@epoch/agent";
import { type Db, schema } from "@epoch/db";
import { and, eq, gte, inArray, lt, lte } from "drizzle-orm";
import { z } from "zod";
import { MarketPoolRowSchema } from "../contracts/market";
import { type OverviewDatasourceClient, resolveOverviewDatasourceClient } from "../services/market";
import {
  basketInput,
  closedSessions,
  cnSymbol,
  evidenceTable,
  feedIssue,
  median,
  researchResult,
  shanghaiDay,
  stopFeed,
} from "./short-term";

const source = "equity.pool.cn";
const payload = z.object({
  rows: z.array(MarketPoolRowSchema.extend({ symbol: cnSymbol })).min(1),
  skipped: z.number().int().nonnegative().default(0),
  date: z.iso.date().optional(),
});
type Row = z.infer<typeof MarketPoolRowSchema>;
type Pool = { date: string; rows: Map<string, Row>; skipped: number };
type Tape = Map<string, Map<string, { open: number; close: number; volume: number }>>;

async function readPool(
  client: OverviewDatasourceClient,
  date: string,
  pool: "limit_up" | "broken",
  onFailure: (error: unknown) => void,
  signal?: AbortSignal,
  members?: Set<string>,
): Promise<Pool | null> {
  try {
    const response = await client.run(source, { date, pool }, { timeoutMs: 8000, signal });
    const data = payload.parse(response.data);
    if (data.date && data.date !== date) return null;
    const rows = new Map<string, Row>();
    for (const row of data.rows) {
      if (members && !members.has(row.symbol)) continue;
      if (rows.has(row.symbol)) return null;
      rows.set(row.symbol, row);
    }
    return { date, rows, skipped: data.skipped };
  } catch (error) {
    signal?.throwIfAborted();
    onFailure(error);
    return null;
  }
}

/** Only read the union of seals, including names that subsequently disappeared. */
export async function loadTape(db: Db, symbols: string[], days: string[], now: number) {
  const tape: Tape = new Map();
  if (!symbols.length) return tape;
  const { instruments: i, candles: c } = schema;
  const rows = await db
    .select({ symbol: i.symbol, ts: c.ts, open: c.open, close: c.close, volume: c.volume })
    .from(i)
    .innerJoin(c, eq(i.id, c.instrumentId))
    .where(
      and(
        eq(i.market, "cn"),
        eq(i.assetClass, "equity"),
        inArray(i.symbol, symbols),
        eq(c.interval, "1d"),
        gte(c.ts, new Date(`${days[0]}T00:00:00+08:00`)),
        lt(c.ts, new Date(`${days.at(-1)}T16:00:00Z`)),
        lte(c.ts, new Date(now)),
        lte(c.ingestedAt, new Date(now)),
      ),
    );
  const duplicates = new Set<string>();
  for (const bar of rows) {
    if (!(bar.volume > 0 && bar.open > 0 && bar.close > 0)) continue;
    const byDay = tape.get(bar.symbol) ?? new Map<string, typeof bar>();
    const d = shanghaiDay(bar.ts.getTime()),
      key = bar.symbol + d;
    if (byDay.has(d)) duplicates.add(key);
    if (duplicates.has(key)) byDay.delete(d);
    else byDay.set(d, bar);
    tape.set(bar.symbol, byDay);
  }
  return tape;
}

function levels(pool: Pool) {
  const groups = new Map<number, string[]>();
  for (const { symbol, consecutiveBoards: height } of pool.rows.values()) {
    if (!height) continue;
    const tier = groups.get(height) ?? [];
    tier.push(symbol);
    groups.set(height, tier);
  }
  return [...groups.entries()].sort(([a], [b]) => b - a);
}

function summary(pool: Pool) {
  const tiers = levels(pool).map(([height, names]) => ({ height, count: names.length }));
  return {
    date: pool.date,
    sealed: pool.rows.size,
    tiers,
    unknownHeight: pool.rows.size - tiers.reduce((sum, t) => sum + t.count, 0),
    skipped: pool.skipped,
  };
}

/** A price series cannot prove a limit-up. Check membership PLUS the vendor's strict streak. */
function rotation(base: Pool | null, next: Pool | null, tape: Tape, following?: Pool) {
  if (
    !base ||
    !next ||
    [base, next, ...(following ? [following] : [])].some(
      (p) => p.skipped || summary(p).unknownHeight,
    )
  )
    return null;
  const [high, second] = levels(base);
  if (!high || !second || high[0] < 2) return null;
  // Suspension, a missing daily bar or a tied incumbent still on the board is not a handover.
  if (high[1].some((s) => next.rows.has(s))) return [];
  if (high[1].some((s) => !tape.get(s)?.has(next.date))) return null;
  return second[1].filter(
    (s) =>
      next.rows.get(s)?.consecutiveBoards === second[0] + 1 &&
      (!following || following.rows.get(s)?.consecutiveBoards === second[0] + 2),
  );
}

function dailyVolume(tape: Tape, symbol: string, days: string[], price?: number) {
  const bars = tape.get(symbol);
  const last = bars?.get(days.at(-1)!);
  if (!last || (price !== undefined && Math.abs(last.close - price) > 0.005)) return null;
  const volumes = days.slice(-6, -1).flatMap((d) => bars?.get(d)?.volume ?? []);
  return volumes.length === 5 ? last.volume / median(volumes)! : null;
}

function feedback(previous: Pool, current: Pool, tape: Tape, days: string[]) {
  const sample = [...previous.rows.values()].flatMap((r) => {
    const series = tape.get(r.symbol);
    const prior = series?.get(previous.date),
      bar = series?.get(current.date);
    const seal = current.rows.get(r.symbol);
    if (
      !bar ||
      !prior ||
      Math.abs(prior.close - r.price) > 0.005 ||
      (seal && Math.abs(bar.close - seal.price) > 0.005)
    )
      return [];
    return [
      {
        symbol: r.symbol,
        openGap: bar.open / prior.close - 1,
        closeReturn: bar.close / prior.close - 1,
        openToClose: bar.close / bar.open - 1,
      },
    ];
  });
  const comparable = sample.length;
  const first = [...previous.rows.values()].filter((r) => r.consecutiveBoards === 1);
  const high =
    previous.skipped || summary(previous).unknownHeight ? undefined : levels(previous)[0];
  const priorHighs =
    high && high[0] >= 2
      ? high[1].slice(0, 5).map((symbol) => ({
          symbol,
          priorHeight: high[0],
          stillSealed:
            current.skipped || !tape.get(symbol)?.has(current.date)
              ? null
              : current.rows.has(symbol),
          ...sample.find((r) => r.symbol === symbol),
          volumeMultiple: dailyVolume(tape, symbol, days, current.rows.get(symbol)?.price),
        }))
      : [];
  return {
    priorSeals: previous.rows.size,
    comparable,
    missing: previous.rows.size - comparable,
    firstBoardRetention:
      previous.skipped ||
      current.skipped ||
      summary(previous).unknownHeight ||
      summary(current).unknownHeight
        ? null
        : {
            prior: first.length,
            advanced: first.filter((r) => current.rows.get(r.symbol)?.consecutiveBoards === 2)
              .length,
          },
    priorHighs,
    openGapMedian: median(sample.map((r) => r.openGap)),
    closeReturnMedian: median(sample.map((r) => r.closeReturn)),
    openToCloseMedian: median(sample.map((r) => r.openToClose)),
    negativeCloses: sample.filter((r) => r.closeReturn < 0).length,
    worst: sample
      .filter((r) => r.closeReturn < 0)
      .sort((a, b) => a.closeReturn - b.closeReturn)
      .slice(0, 3),
  };
}

const parameters = z.object({
  date: z.iso
    .date()
    .optional()
    .describe("Last CLOSED Shanghai session; omit to auto-select, including before open"),
  basket: basketInput.optional(),
  volumeThreshold: z
    .number()
    .min(1)
    .max(20)
    .default(2)
    .describe(
      "Volume / previous five sessions' median; a research threshold, not a trading signal",
    ),
  limit: z.number().int().min(1).max(30).default(10),
  offset: z.number().int().nonnegative().default(0),
});

export function limitLadder(db: Db) {
  return defineTool({
    name: "review_limit_ladder",
    timeoutMs: 36000,
    label: "Closed-session limit ladder",
    description:
      "CN close review: last 3 limit-up pools, current broken pool, prior cohort feedback, high volume and two-step rotation. Optional documented basket sets scope for ALL metrics. No intraday or PIT claims. Null means insufficient evidence. Never equate height with leadership. Fractions except multiples.",
    parameters,
    execute: async ({ date, basket, volumeThreshold, limit, offset }, { signal }) => {
      const now = Date.now();
      const days = closedSessions(date, now, 8);
      const end = days.at(-1);
      if (!end || (date && date !== end))
        return researchResult({
          date,
          status:
            date && Date.parse(`${date}T15:00:00+08:00`) > now ? "not_closed" : "non_trading_day",
        });
      const members = basket && new Set(basket.symbols);
      const client = resolveOverviewDatasourceClient();
      const failures: object[] = [];
      let stopped = false;
      const get = (day: string, pool: "limit_up" | "broken" = "limit_up") => {
        signal?.throwIfAborted();
        if (stopped) return null;
        return readPool(
          client,
          day,
          pool,
          (error) => {
            failures.push({ day, pool, ...feedIssue(error) });
            stopped = stopFeed(error);
          },
          signal,
          members,
        );
      };
      const meta = {
        date: end,
        asOf: new Date(now).toISOString(),
        source,
        failures,
        scope: basket ?? "market",
        retrospective: true,
      };
      const current = await get(end);
      if (!current) return researchResult({ ...meta, status: "unavailable" });
      signal?.throwIfAborted();
      const previous = await get(days.at(-2)!);
      const older = await get(days.at(-3)!);
      const broken = await get(end, "broken");
      const pools = [older, previous, current];
      const symbols = new Set(pools.flatMap((p) => (p ? [...p.rows.keys()] : [])));
      const tape = await loadTape(db, [...symbols], days, now);
      const brokenUsable =
        broken &&
        !broken.skipped &&
        !current.skipped &&
        ![...broken.rows.keys()].some((s) => current.rows.has(s));
      const totalTouches = brokenUsable ? broken.rows.size + current.rows.size : 0;
      const history = pools.map((pool, i) =>
        pool ? summary(pool) : { date: days.at(i - 3), unavailable: true },
      );
      const rows = [...current.rows.values()]
        .sort(
          (a, b) =>
            (b.consecutiveBoards ?? 0) - (a.consecutiveBoards ?? 0) ||
            (a.firstSealTime ?? "~").localeCompare(b.firstSealTime ?? "~") ||
            a.symbol.localeCompare(b.symbol),
        )
        .map((r) => {
          const volumeMultiple = dailyVolume(tape, r.symbol, days, r.price);
          const height = r.consecutiveBoards ?? null;
          return {
            symbol: r.symbol,
            name: r.name,
            height,
            firstSeal: r.firstSealTime,
            lastSeal: r.lastSealTime,
            brokenCount: r.brokenCount,
            sealAmountCny: r.sealAmount,
            turnoverRate: r.turnoverRate,
            volumeMultiple,
            volumeExpansion: volumeMultiple === null ? null : volumeMultiple >= volumeThreshold,
          };
        });
      const page = rows.slice(offset, offset + limit);
      const priorCohort = previous ? feedback(previous, current, tape, days) : null;
      const evidence = {
        ...meta,
        status:
          !brokenUsable ||
          priorCohort?.missing ||
          rows.some((r) => r.volumeMultiple === null) ||
          history.some((h) => "unavailable" in h || h.skipped || h.unknownHeight)
            ? "partial"
            : "observed_pools_only",
        history,
        broken: brokenUsable ? broken.rows.size : null,
        brokenShare: totalTouches && broken ? broken.rows.size / totalTouches : null,
        priorCohort,
        rotation: {
          pending: rotation(previous, current, tape),
          confirmed: rotation(older, previous, tape, current),
        },
        volumeThreshold,
        volumeComparable: rows.filter((r) => r.volumeMultiple !== null).length,
        expanded: rows.filter((r) => r.volumeExpansion).length,
        total: rows.length,
        offset,
        next: offset + limit < rows.length ? offset + limit : null,
        rows: page,
        basis:
          "Requested pool dates (vendor may not echo); local daily bars, no fill or adjustment guarantee. Rotation: all highest absent with daily trades; next tier continues one (pending) or two (confirmed) sessions. Not proof of leadership or causality.",
      };
      return researchResult(
        evidence,
        page.length
          ? evidenceTable(
              source,
              days.at(-3)!,
              end,
              rows.length,
              rows.length,
              [
                { label: "symbol", format: "symbol" },
                { label: "name", format: "text" },
                { label: "height", format: "number" },
                { label: "firstSeal", format: "text" },
                { label: "lastSeal", format: "text" },
                { label: "brokenCount", format: "number" },
                { label: "dailyVolumeMultiple", format: "multiple" },
                { label: "sealAmountCny", format: "number" },
              ],
              page.map((r) => [
                r.symbol,
                r.name,
                r.height,
                r.firstSeal ?? null,
                r.lastSeal ?? null,
                r.brokenCount ?? null,
                r.volumeMultiple,
                r.sealAmountCny ?? null,
              ]),
            )
          : undefined,
      );
    },
  });
}
