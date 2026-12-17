import { defineTool } from "@epoch/agent";
import { type Db, schema } from "@epoch/db";
import { and, eq, gte, lt, lte } from "drizzle-orm";
import { z } from "zod";
import {
  closedSessions,
  cnSymbol,
  codes,
  evidenceTable,
  median,
  nextSession,
  researchResult,
  shanghaiDay,
} from "./short-term";

const hypothesis = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("name"),
    tokens: z
      .array(z.string().trim().min(1).max(8))
      .min(1)
      .max(8)
      .describe(
        "Only for an evidenced name hypothesis. Explicit literal substrings joined by OR. Never regex.",
      ),
  }),
  z.object({
    kind: z.enum(["region", "narrative", "industry"]),
    symbols: codes,
    evidence: z
      .string()
      .trim()
      .min(1)
      .max(250)
      .describe("Dated membership reference. Do not infer location from a ticker."),
  }),
]);
const parameters = z.object({
  anchor: cnSymbol.describe("Trigger, always excluded from the response and controls"),
  date: z.iso.date().optional().describe("Closed event day D. Omit for last close."),
  group: hypothesis,
  threshold: z
    .number()
    .min(0.01)
    .max(0.3)
    .default(0.05)
    .describe("Strong day return threshold, fraction, not a limit board"),
  sessions: z
    .number()
    .int()
    .min(1)
    .max(45)
    .default(5)
    .describe("Daily rematched summary window ending D. Detail shows up to five latest days."),
  limit: z.number().int().min(2).max(30).default(10),
});

type Bar = { open: number; close: number; volume: number };
type Stock = {
  symbol: string;
  name: string;
  board: string | null;
  limit: number | null;
  shares: number | null;
  bars: Map<string, Bar>;
};
type Matched = Stock & { cap: number; stratum: string };
type Pair = { stock: Matched; control: Matched };

// The left join keeps missing D and D+1 names in the original population.
async function load(db: Db, days: string[], now: number) {
  const { candles: c, instruments: i } = schema;
  const rows = await db
    .select({
      symbol: i.symbol,
      name: i.name,
      board: i.board,
      limit: i.priceLimitPct,
      shares: i.sharesOutstanding,
      ts: c.ts,
      open: c.open,
      close: c.close,
      volume: c.volume,
    })
    .from(i)
    .leftJoin(
      c,
      and(
        eq(i.id, c.instrumentId),
        eq(c.interval, "1d"),
        gte(c.ts, new Date(`${days[0]}T00:00:00+08:00`)),
        lt(c.ts, new Date(`${days.at(-1)}T16:00:00Z`)),
        lte(c.ts, new Date(now)),
        lte(c.ingestedAt, new Date(now)),
      ),
    )
    .where(and(eq(i.market, "cn"), eq(i.assetClass, "equity")));
  const stocks = new Map<string, Stock>();
  for (const { ts, open, close, volume, ...meta } of rows) {
    const stock = stocks.get(meta.symbol) ?? { ...meta, bars: new Map<string, Bar>() };
    if (ts && open && close && volume && open > 0 && close > 0 && volume > 0)
      stock.bars.set(shanghaiDay(ts.getTime()), { open, close, volume });
    stocks.set(meta.symbol, stock);
  }
  return stocks;
}

function change(stock: Stock, from: string, to: string) {
  const a = stock.bars.get(from),
    b = stock.bars.get(to);
  return a && b ? b.close / a.close - 1 : null;
}
function summary(values: number[], threshold: number) {
  return {
    n: values.length,
    median: median(values),
    up: values.filter((v) => v > 0).length,
    strong: values.filter((v) => v >= threshold - 1e-10).length,
    weak: values.filter((v) => v <= -threshold + 1e-10).length,
  };
}
function returns(stocks: Stock[], from: string, to: string) {
  return stocks.flatMap((s) => change(s, from, to) ?? []);
}
function continuation(
  stocks: Stock[],
  prior: string,
  day: string,
  next: string | undefined,
  threshold: number,
) {
  const strong = stocks.filter((s) => (change(s, prior, day) ?? -Infinity) >= threshold - 1e-10);
  const outcomes = next ? returns(strong, day, next) : [];
  return {
    strong: strong.length,
    observed: outcomes.length,
    positive: outcomes.filter((x) => x > 0).length,
    negative: outcomes.filter((x) => x < 0).length,
    median: median(outcomes),
  };
}
function response(pairs: Pair[], from: string, to: string, threshold: number) {
  const observed = pairs.flatMap(({ stock, control }) => {
    const a = change(stock, from, to),
      b = change(control, from, to);
    return a !== null && b !== null ? [{ a, b }] : [];
  });
  return {
    date: to,
    paired: observed.length,
    group: summary(
      observed.map((r) => r.a),
      threshold,
    ),
    control: summary(
      observed.map((r) => r.b),
      threshold,
    ),
    medianSpread: median(observed.map((r) => r.a - r.b)),
    outperforming: observed.filter((r) => r.a > r.b).length,
  };
}

// Greedy one-to-one matching is deterministic. Never use event returns or later availability to pick peers.
function match(universe: Matched[], targets: Set<string>) {
  const available = new Map<string, Matched[]>();
  for (const stock of universe) {
    if (targets.has(stock.symbol)) continue;
    const pool = available.get(stock.stratum) ?? [];
    pool.push(stock);
    available.set(stock.stratum, pool);
  }
  const pairs: Pair[] = [];
  for (const stock of universe) {
    if (!targets.has(stock.symbol)) continue;
    const pool = available.get(stock.stratum);
    if (!pool?.length) continue;
    let lo = 0,
      hi = pool.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pool[mid]!.cap < stock.cap) lo = mid + 1;
      else hi = mid;
    }
    const distance = (i: number) =>
      pool[i] ? Math.abs(Math.log(pool[i]!.cap / stock.cap)) : Infinity;
    let idx = distance(lo - 1) <= distance(lo) ? lo - 1 : lo;
    if (distance(idx) > Math.log(1.25) + 1e-10) continue;
    while (idx > 0 && pool[idx - 1]!.cap === pool[idx]!.cap) idx--;
    pairs.push({ stock, control: pool.splice(idx, 1)[0]! });
  }
  return pairs;
}

function partition(stocks: Stock[], anchor: string, members: Set<string>, prior: string) {
  const universe = stocks
    .flatMap((stock) => {
      const close = stock.bars.get(prior)?.close;
      if (
        stock.symbol === anchor ||
        !stock.board ||
        !stock.limit ||
        !stock.shares ||
        stock.shares <= 0 ||
        !close
      )
        return [];
      const stratum = `${stock.board}:${stock.limit}:${/^\*?ST/i.test(stock.name)}`;
      return [{ ...stock, cap: close * stock.shares, stratum }];
    })
    .sort((a, b) => a.cap - b.cap || a.symbol.localeCompare(b.symbol));
  const pairs = match(universe, members);
  return { universe, pairs };
}

function compareDay(
  { universe, pairs }: ReturnType<typeof partition>,
  core: Stock,
  prior: string,
  day: string,
  after: string | undefined,
  threshold: number,
) {
  const event = response(pairs, prior, day, threshold);
  const aligned = pairs.filter((p) => p.stock.bars.has(day) && p.control.bars.has(day));
  const tail = Math.floor(universe.length / 5);
  const measure = (names: Stock[]) => ({
    ...summary(returns(names, prior, day), threshold),
    follow: continuation(names, prior, day, after, threshold),
  });
  return {
    anchorReturn: change(core, prior, day),
    event,
    group: measure(aligned.map((p) => p.stock)),
    control: measure(aligned.map((p) => p.control)),
    small: measure(universe.slice(0, tail)),
    large: measure(universe.slice(universe.length - tail)),
  };
}

type Observation = ReturnType<typeof compareDay>;
const comparable = (d: Observation) => d.anchorReturn !== null && d.event.paired >= 3;

// Compare equal calendar windows, not the last N successful days. Missing
// evidence must not quietly extend the shelf life of an old narrative.
export function compareWindows(days: Observation[]) {
  const width = Math.floor(days.length / 2);
  if (!width) return { status: "insufficient_windows" };
  const measure = (sample: Observation[]) => {
    const valid = sample.filter(comparable);
    const spread = (metric: "strong" | "weak" | "up") =>
      median(valid.map((d) => (d.group[metric] - d.control[metric]) / d.event.paired));
    return {
      from: sample[0]!.event.date,
      to: sample.at(-1)!.event.date,
      usable: valid.length,
      strongShareEdge: spread("strong"),
      weakShareEdge: spread("weak"),
      breadthEdge: spread("up"),
      pairedReturnEdge: median(valid.flatMap((d) => d.event.medianSpread ?? [])),
    };
  };
  const prior = measure(days.slice(-2 * width, -width)),
    recent = measure(days.slice(-width));
  const enough = width >= 3 && prior.usable === width && recent.usable === width;
  return {
    status: enough ? "comparable" : "insufficient_windows",
    width,
    prior,
    recent,
    change: enough
      ? {
          strongShareEdge: recent.strongShareEdge! - prior.strongShareEdge!,
          weakShareEdge: recent.weakShareEdge! - prior.weakShareEdge!,
          breadthEdge: recent.breadthEdge! - prior.breadthEdge!,
          pairedReturnEdge: recent.pairedReturnEdge! - prior.pairedReturnEdge!,
        }
      : null,
    basis:
      "Medians of daily group-minus-control spreads. Equal trailing halves; omit earliest odd day. Descriptive, not a trading rule. No next-day outcomes.",
  };
}
function rolling(days: Observation[]) {
  const usable = days.filter(comparable);
  const totals = (key: "group" | "control" | "small" | "large") =>
    usable.reduce(
      (a, r) => {
        const s = r[key];
        a.observations += s.n;
        a.strong += s.strong;
        a.weak += s.weak;
        a.up += s.up;
        a.strongNextObserved += s.follow.observed;
        a.strongNextPositive += s.follow.positive;
        a.strongNextNegative += s.follow.negative;
        return a;
      },
      {
        observations: 0,
        strong: 0,
        weak: 0,
        up: 0,
        strongNextObserved: 0,
        strongNextPositive: 0,
        strongNextNegative: 0,
      },
    );
  return {
    from: days[0]?.event.date,
    to: days.at(-1)?.event.date,
    requested: days.length,
    usable: usable.length,
    moreStrongDays: usable.filter((d) => d.group.strong > d.control.strong).length,
    positiveSpreadDays: usable.filter(
      (d) => d.event.medianSpread !== null && d.event.medianSpread > 0,
    ).length,
    group: totals("group"),
    control: totals("control"),
    small: totals("small"),
    large: totals("large"),
    basis:
      "Daily re-matching by prior close. Require anchor return and >=3 aligned pairs. Counts are stock-days, not independent trials. Strong next-day signs are retrospective only.",
  };
}

function observe(stock: Stock, days: string[], next?: string) {
  const d = days.at(-1)!;
  const bar = stock.bars.get(d);
  const prior = days.slice(-6, -1).flatMap((day) => stock.bars.get(day)?.volume ?? []);
  const prev = stock.bars.get(days.at(-2)!);
  const following = next && stock.bars.get(next);
  return {
    symbol: stock.symbol,
    name: stock.name,
    capProxyCny: prev && stock.shares && stock.shares > 0 ? prev.close * stock.shares : null,
    change: change(stock, days.at(-2)!, d),
    volumeMultiple: bar && prior.length === 5 ? bar.volume / median(prior)! : null,
    turnover: bar && stock.shares && stock.shares > 0 ? bar.volume / stock.shares : null,
    openToClose: bar ? bar.close / bar.open - 1 : null,
    nextGap: bar && following ? following.open / bar.close - 1 : null,
    nextReturn: next ? change(stock, d, next) : null,
  };
}

export function attentionTool(db: Db) {
  return defineTool({
    name: "compare_attention_cohort",
    label: "Attention & capitalization controls",
    description:
      "Test a name/homophone, documented region or narrative around an anchor. Local CN closed daily bars, prior size matched controls, small vs large tails, five-session relationship and separately labelled subsequent evidence. No causal or PIT claim. Fractions.",
    parameters,
    execute: async ({ date, anchor, group, threshold, limit, sessions }, { signal }) => {
      const now = Date.now();
      const windowDays = closedSessions(date, now, Math.max(6, sessions + 1));
      const days = windowDays.slice(-6);
      const end = days.at(-1),
        prior = days.at(-2);
      if (!end || !prior) return researchResult({ status: "not_closed_session", date });
      const next = nextSession(end);
      const after = next && closedSessions(next, now, 1).length ? next : undefined;
      const stocks = await load(db, after ? [...windowDays, after] : windowDays, now);
      const core = stocks.get(anchor);
      if (!core) return researchResult({ status: "unknown_anchor", anchor });
      const members = new Set(
        group.kind === "name"
          ? [...stocks.values()]
              .filter((s) => group.tokens.some((t) => s.name.includes(t)))
              .map((s) => s.symbol)
          : group.symbols,
      );
      members.delete(anchor);
      const all = [...stocks.values()];
      const { universe, pairs } = partition(all, anchor, members, prior);
      const pairedNames = new Set(pairs.map((p) => p.stock.symbol));
      const targets = [...members].flatMap((s) => stocks.get(s) ?? []);
      const span = windowDays.slice(-sessions - 1);
      const comparisons = span.slice(1).map((d, i) => {
        signal?.throwIfAborted();
        const cohort = d === end ? { universe, pairs } : partition(all, anchor, members, span[i]!);
        return compareDay(cohort, core, span[i]!, d, span[i + 2] ?? after, threshold);
      });
      const timeline = comparisons
        .slice(-5)
        .map(({ anchorReturn, event }) => ({ anchorReturn, ...event }));
      const edge = (s: Stock) => {
        const values = days.slice(1).flatMap((d, i) => {
          const a = change(core, days[i]!, d),
            b = change(s, days[i]!, d);
          return a === null || b === null ? [] : [{ a, b }];
        });
        return {
          overlap: values.length,
          sameDirection: values.filter((v) => v.a * v.b > 0).length,
          opposite: values.filter((v) => v.a * v.b < 0).length,
          independentUp: values.filter((v) => v.a < 0 && v.b > 0).length,
        };
      };
      const outcomes = targets
        .map((s) => ({
          ...observe(s, days, after),
          ...edge(s),
          control: pairs.find((p) => p.stock.symbol === s.symbol)?.control.symbol ?? null,
        }))
        .sort(
          (a, b) =>
            (b.change ?? -Infinity) - (a.change ?? -Infinity) || a.symbol.localeCompare(b.symbol),
        );
      const ranked = outcomes.filter((r) => r.change !== null);
      const shown =
        ranked.length <= limit
          ? ranked
          : [...ranked.slice(0, Math.ceil(limit / 2)), ...ranked.slice(-Math.floor(limit / 2))];
      const last = comparisons.at(-1)!;
      const event = timeline.at(-1)!;
      const source = `${anchor} · CN · 1D · ±${Number((threshold * 100).toFixed(3))}%`;
      const currentPairs = pairs.filter((p) => p.stock.bars.has(end) && p.control.bars.has(end));
      const { small, large } = last;
      const groups = [last.group, last.control, small, large];
      const follow = groups.map((g) => g.follow);
      const totals = rolling(comparisons);
      const comparison = evidenceTable(
        source,
        totals.from!,
        end,
        timeline.length,
        timeline.length,
        [
          { label: "sessionDate", format: "text" },
          { label: "anchorReturn", format: "percent" },
          { label: "paired", format: "number" },
          { label: "strongCount", format: "number" },
          { label: "controlStrong", format: "number" },
          { label: "weakCount", format: "number" },
          { label: "controlWeak", format: "number" },
          { label: "medianSpread", format: "points" },
        ],
        timeline.map((t) => [
          t.date,
          t.anchorReturn,
          t.paired,
          t.group.strong,
          t.control.strong,
          t.group.weak,
          t.control.weak,
          t.medianSpread,
        ]),
      );
      const metrics = evidenceTable(
        source,
        end,
        end,
        groups.length,
        groups.length,
        [
          { label: "sampleGroup", format: "text" },
          { label: "size", format: "number" },
          { label: "breadth", format: "share" },
          { label: "strongCount", format: "number" },
          { label: "weakCount", format: "number" },
          { label: "medianClose", format: "percent" },
          { label: "nextObserved", format: "number" },
          { label: "nextMedian", format: "percent" },
        ],
        groups.map((g, i) => [
          ["attention", "matched", "smallest", "largest"][i]!,
          g.n,
          g.n ? g.up / g.n : null,
          g.strong,
          g.weak,
          g.median,
          after ? follow[i]!.observed : null,
          follow[i]!.median,
        ]),
      );
      comparison.blocks.push(...metrics.blocks);
      if (sessions > 1 && totals.usable) {
        const labels = ["attention", "matched", "smallest", "largest"];
        const counts = [totals.group, totals.control, totals.small, totals.large];
        comparison.blocks.push(
          ...evidenceTable(
            source,
            totals.from!,
            end,
            4,
            4,
            [
              { label: "periodGroup", format: "text" },
              { label: "observations", format: "number" },
              { label: "strongRate", format: "share" },
              { label: "weakRate", format: "share" },
              { label: "nextObserved", format: "number" },
              { label: "nextPositive", format: "share" },
            ],
            counts.map((s, i) => [
              labels[i]!,
              s.observations,
              s.observations ? s.strong / s.observations : null,
              s.observations ? s.weak / s.observations : null,
              s.strongNextObserved,
              s.strongNextObserved ? s.strongNextPositive / s.strongNextObserved : null,
            ]),
          ).blocks,
        );
      }
      if (shown.length)
        comparison.blocks.push(
          ...evidenceTable(
            source,
            days[0]!,
            end,
            members.size,
            ranked.length,
            [
              { label: "symbol", format: "symbol" },
              { label: "name", format: "text" },
              { label: "change", format: "percent" },
              { label: "dailyVolumeMultiple", format: "multiple" },
              { label: "totalTurnover", format: "percent" },
              { label: "capProxyCny", format: "number" },
              { label: "control", format: "symbol" },
              { label: "sameDirection", format: "number" },
              { label: "opposite", format: "number" },
            ],
            shown.map((r) => [
              r.symbol,
              r.name,
              r.change,
              r.volumeMultiple,
              r.turnover,
              r.capProxyCny,
              r.control,
              r.sameDirection,
              r.opposite,
            ]),
          ).blocks,
        );
      return researchResult(
        {
          source,
          date: end,
          asOf: new Date(now).toISOString(),
          status:
            !core.bars.has(end) || !core.bars.has(prior)
              ? "missing_anchor_bar"
              : event.paired < 3
                ? "insufficient_pairs"
                : "retrospective",
          scope: group,
          threshold,
          anchor: observe(core, days, after),
          members: members.size,
          matched: pairs.length,
          unmatched: [...members].filter((s) => !pairedNames.has(s)).slice(0, 20),
          all: summary(returns(targets, prior, end), threshold),
          rolling: totals,
          windows: compareWindows(comparisons),
          timeline,
          followUp: after ? response(currentPairs, end, after, threshold) : null,
          strongFollowUp: { date: after ?? null, group: follow[0], control: follow[1] },
          sizeContext: {
            eligible: universe.length,
            small,
            large,
          },
          rows: shown,
          basis:
            "D-1 close × current total shares, not free float. Current names & board metadata, retrospective only. Anchor excluded. Same board/limit/ST nearest size within factor 1.25, without replacement. Size tails are market quintiles, not matched. Display best AND worst. No fill or causal inference. Follow-up is NOT an input.",
        },
        comparison,
      );
    },
  });
}
