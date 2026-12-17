import { defineTool } from "@epoch/agent";
import { BROKER_BOOK_ID, BROKER_BOOK_LIMIT, brokerOpening } from "@epoch/datasource";
import { type Db, schema } from "@epoch/db";
import { and, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { resolveOverviewDatasourceClient } from "../services/market";
import { attentionTool } from "./attention";
import { flowTool } from "./flow";
import { intradayComparison } from "./intraday-comparison";
import { limitLadder } from "./limit-ladder";
import { batchSource, fetchFocus, focusSymbols, prepareFocus } from "./opening-focus";
import { openingReplay } from "./opening-replay";
import { participationTool } from "./participation";
import { relayBacktestTool } from "./relay-backtest";
import { environmentTool } from "./relay-environment";
import {
  basketInput,
  cnSymbol,
  shanghaiDay as day,
  evidenceTable,
  feedIssue,
  median,
  researchResult as result,
  sessionsThrough,
} from "./short-term";
import { rotationReport, themeRotation } from "./theme-rotation";

const ratio = (a: number, b?: number | null) => (b && b > 0 ? a / b : null);
const change = (a: number, b?: number | null) => (b && b > 0 && a > 0 ? a / b - 1 : null);
const quote = z.object({
  symbol: z.string().regex(/^\d{6}\.(SH|SZ|BJ)$/),
  price: z.number().positive(),
  volume: z.number().positive(),
  amount: z.number().positive(),
  prevClose: z.number().nonnegative(),
  time: z.iso.datetime({ offset: true }),
  floatMarketCap: z.number().nonnegative().optional(),
  capBasis: z.literal("previous_close_scaled").optional(),
  marketCap: z.number().nonnegative().optional(),
});
const dateInput = z.iso
  .date()
  .optional()
  .describe("Shanghai date, defaults to today; past dates are retrospective only");
const rankings = [
  "volumeMultiple",
  "floatTurnover",
  "amountCny",
  "gap",
  "priorDayVolumeShare",
  "totalTurnover",
] as const;

export const priorPlan = z
  .object({
    date: z.iso.date().describe("Target opening session"),
    recordedAt: z.iso.datetime({ offset: true }),
    evidence: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("Reference to the supplied prior plan, never a guess"),
    ranges: z
      .array(
        z
          .object({ symbol: cnSymbol, low: z.number().min(-1), high: z.number().min(-1) })
          .refine((r) => r.low <= r.high, "Lower bound exceeds upper bound"),
      )
      .min(1)
      .max(20)
      .refine(
        (rows) => new Set(rows.map((r) => r.symbol)).size === rows.length,
        "Distinct symbols required",
      ),
  })
  .describe(
    "Only quote an explicit prior plan with its real timestamp before 09:15 Shanghai. Never invent a plan. Opening gap bounds are fractions, e.g. 0.04 for +4%.",
  );

export function comparePlan(date: string, plan: z.infer<typeof priorPlan>, rows: Row[]) {
  if (plan.date !== date || Date.parse(plan.recordedAt) >= Date.parse(`${date}T09:15:00+08:00`))
    return { status: "wrong_session_or_late" };
  // Referenced scenarios are not immutable PIT records. Avoid floating point boundary flips.
  const comparisons = plan.ranges.map(({ symbol, low, high }) => {
    const gap = rows.find((r) => r.symbol === symbol)?.gap ?? null;
    const outcome =
      gap === null
        ? "unknown"
        : gap < low - 1e-10
          ? "below"
          : gap > high + 1e-10
            ? "above"
            : "within";
    return { symbol, low, high, gap, outcome };
  });
  return {
    status: "supplied_unverified",
    recordedAt: plan.recordedAt,
    evidence: plan.evidence,
    comparisons,
  };
}
export async function opening(
  db: Db,
  date: string,
  now: number,
  fetchQuotes: () => Promise<unknown>,
  focus?: string[],
  historyOnly = false,
) {
  const start = Date.parse(`${date}T00:00:00+08:00`);
  const from = start + 565 * 60000;
  const end = from + 300000;
  const days = sessionsThrough(date, 7);
  const scope = focus ? "focus" : "market";
  const empty = { date, scope, rows: [], universe: focus?.length ?? 0, covered: 0 };
  if (days.at(-1) !== date) return { ...empty, status: "non_trading_day" };
  if (!historyOnly && now < from) return { ...empty, status: "not_ready" };
  const live = new Map<string, z.infer<typeof quote>>();
  let liveSource = "quote.all.cn";
  let feed = "outside_window";
  let feedFailure: { code: string; httpStatus: number | null } | undefined;
  let batches: number | undefined;
  if (!historyOnly && now < end) {
    try {
      const payload = z
        .object({
          source: z.enum([BROKER_BOOK_ID, batchSource]).optional(),
          quotes: z.array(z.unknown()),
          attempted: z.number().optional(),
          receivedAt: z.number().optional(),
          failure: z.object({ code: z.string(), httpStatus: z.number().nullable() }).optional(),
        })
        .parse(await fetchQuotes());
      if (payload.source) liveSource = payload.source;
      if (payload.source === batchSource) {
        batches = payload.attempted;
        feedFailure = payload.failure;
        if (payload.receivedAt !== undefined && payload.receivedAt >= end)
          return { ...empty, status: "expired" };
        now = Math.max(now, payload.receivedAt ?? now);
      }
      for (const raw of payload.quotes) {
        const q = quote.safeParse(raw);
        if (!q.success || (focus && !focus.includes(q.data.symbol))) continue;
        const ts = Date.parse(q.data.time);
        const previous = live.get(q.data.symbol);
        if (ts >= from && ts <= now && ts < end && (!previous || ts > Date.parse(previous.time)))
          live.set(q.data.symbol, q.data);
      }
      feed = live.size ? "preopen_snapshot" : feedFailure ? "feed_error" : "no_valid_prints";
    } catch (error) {
      feed = "feed_error";
      feedFailure = feedIssue(error);
    }
  }
  const { instruments: i, instrumentIndustries: industry, auctionPrints: a, candles: c } = schema;
  const stocks = await db
    .select({
      id: i.id,
      symbol: i.symbol,
      name: i.name,
      sector: sql<string | null>`coalesce(nullif(${industry.industry},''),nullif(${i.sector},''))`,
      shares: i.sharesOutstanding,
    })
    .from(i)
    .leftJoin(
      industry,
      and(eq(industry.symbol, i.symbol), lte(industry.updatedAt, new Date(Math.min(now, end - 1)))),
    )
    .where(
      and(
        eq(i.market, "cn"),
        eq(i.assetClass, "equity"),
        focus ? inArray(i.symbol, focus) : undefined,
      ),
    );
  const ids = focus ? stocks.map((s) => s.id) : undefined;
  const first = days[0] ?? date;
  const prints = await db
    .select({
      id: a.instrumentId,
      date: a.date,
      time: a.time,
      price: a.price,
      volume: a.volume,
      amount: a.amountCny,
      prevClose: a.previousClose,
      source: a.source,
      captured: a.capturedAt,
    })
    .from(a)
    .where(
      and(
        eq(a.session, "open"),
        ids ? inArray(a.instrumentId, ids) : undefined,
        gte(a.date, first),
        lte(a.date, date),
        lte(a.capturedAt, new Date(now)),
      ),
    );
  const bars = await db
    .select({ id: c.instrumentId, ts: c.ts, close: c.close, volume: c.volume })
    .from(c)
    .where(
      and(
        eq(c.interval, "1d"),
        ids ? inArray(c.instrumentId, ids) : undefined,
        gte(c.ts, new Date(`${first}T00:00:00+08:00`)),
        lt(c.ts, new Date(start)),
        lte(c.ingestedAt, new Date(now)),
      ),
    );
  const daily = new Map<string, (typeof bars)[number] | null>();
  for (const bar of bars) {
    const key = bar.id + day(bar.ts.getTime());
    daily.set(key, daily.has(key) || !(bar.volume > 0 && bar.close > 0) ? null : bar);
  }
  const matched = new Map(
    prints
      .filter(
        (p) =>
          /^09:25:[0-5]\d$/.test(p.time) &&
          p.price > 0 &&
          p.volume > 0 &&
          Date.parse(`${p.date}T${p.time}+08:00`) <= now,
      )
      .map((p) => [p.id + p.date, p]),
  );
  const symbols = new Set(stocks.map((s) => s.symbol));
  const all = [
    ...stocks,
    ...Array.from(focus ?? (liveSource === BROKER_BOOK_ID ? [] : live.keys()))
      .filter(
        (symbol) => !symbols.has(symbol) && (focus || /^(60|68|00|30|43|83|87|88|92)/.test(symbol)),
      )
      .map((symbol) => ({ symbol, id: symbol, name: null, sector: null, shares: null })),
  ];
  const rows = all.map((s) => {
    const q = live.get(s.symbol);
    const p = (historyOnly || focus) && now < end ? undefined : matched.get(s.id + date);
    const print = q ?? p;
    const prior = days.slice(0, -1);
    const history = prior.slice(1).map((d, k) => {
      const bar = daily.get(s.id + d);
      const prev = daily.get(s.id + prior[k]);
      const auc = matched.get(s.id + d);
      return {
        date: d,
        close: bar?.close ?? null,
        activity: bar && prev ? bar.volume * prev.close : null,
        ret: change(bar?.close ?? 0, prev?.close),
        volume: auc?.volume ?? null,
        price: auc?.price ?? null,
        gap: change(auc?.price ?? 0, auc?.prevClose ?? prev?.close),
      };
    });
    const volumes = history.flatMap((h) => (h.volume ? [h.volume] : []));
    const gaps = history.flatMap((h) => (h.gap === null ? [] : [h.gap]));
    const medianGap = gaps.length >= 3 ? median(gaps) : null;
    const yesterday = daily.get(s.id + days.at(-2));
    const gap = print ? change(print.price, print.prevClose ?? yesterday?.close) : null;
    const volumeMultiple =
      print && volumes.length >= 3 ? ratio(print.volume, median(volumes)) : null;
    const totalTurnover = q?.marketCap
      ? q.amount / q.marketCap
      : print
        ? ratio(print.volume, s.shares)
        : null;
    return {
      symbol: s.symbol,
      name: s.name,
      sector: s.sector,
      source: q ? liveSource : (p?.source ?? null),
      time: q?.time ?? p?.time ?? null,
      capturedAt: q ? null : (p?.captured.toISOString() ?? null),
      price: print?.price ?? null,
      volume: print?.volume ?? null,
      amountCny: print?.amount ?? null,
      floatMarketCapCny: q?.floatMarketCap || null,
      capBasis: q?.capBasis ?? (q?.floatMarketCap ? "vendor" : null),
      totalMarketCapCny:
        q?.marketCap || (s.shares && s.shares > 0 && print ? print.price * s.shares : null),
      gap,
      gapBaselineDays: gaps.length,
      medianGap,
      gapVsMedian: gap !== null && medianGap !== null ? gap - medianGap : null,
      totalTurnover,
      floatTurnover: q ? ratio(q.amount, q.floatMarketCap) : null,
      priorDayVolumeShare: print ? ratio(print.volume, yesterday?.volume) : null,
      volumeMultiple,
      baselineDays: volumes.length,
      history,
    };
  });
  const covered = rows.filter((r) => r.volume !== null).length;
  return {
    date,
    scope,
    batches,
    previousSession: days.at(-2),
    status:
      historyOnly && now < end
        ? "history_only"
        : !covered
          ? "unavailable"
          : covered < rows.length
            ? "partial"
            : "observed_universe_only",
    feed,
    feedFailure,
    universe: rows.length,
    covered,
    liveRows: rows.filter((r) => live.has(r.symbol)).length,
    asOf: new Date(now).toISOString(),
    retrospective: now >= end,
    rows,
  };
}
type Row = Awaited<ReturnType<typeof opening>>["rows"][number];

type AuctionObservation = Pick<Row, "gap" | "source" | "sector" | "floatTurnover"> & {
  history: { ret: number | null }[];
};
// Form groups on D-1 before looking at D. Missing prints stay in the original denominator.
export function auctionLandscape(rows: AuctionObservation[]) {
  const current = (r: AuctionObservation) =>
    r.source === "quote.all.cn" || r.source === BROKER_BOOK_ID || r.source === batchSource;
  const live = rows.some(current);
  const eligible = (r: AuctionObservation) => r.gap !== null && (!live || current(r));
  function describe(group: AuctionObservation[]) {
    const valid = group.filter(eligible);
    const gaps = valid.map((r) => r.gap!);
    const floats = valid.flatMap((r) => r.floatTurnover ?? []);
    return {
      members: group.length,
      observed: valid.length,
      missing: group.length - valid.length,
      up: gaps.filter((x) => x > 0).length,
      down: gaps.filter((x) => x < 0).length,
      medianGap: median(gaps),
      floatObserved: floats.length,
      medianFloatTurnover: median(floats),
    };
  }
  const market = describe(rows);
  if (!market.observed) return null;
  const prior = (r: AuctionObservation) => r.history.at(-1)?.ret ?? null;
  const aligned = rows.filter((r) => prior(r) !== null).sort((a, b) => prior(a)! - prior(b)!);
  const n = Math.floor(aligned.length / 5);
  const lower = n ? prior(aligned[n - 1]!) : null;
  const upper = n ? prior(aligned[aligned.length - n]!) : null;
  const separated = lower !== null && upper !== null && lower < upper;
  const winners = separated ? describe(aligned.filter((r) => prior(r)! >= upper)) : null;
  const losers = separated ? describe(aligned.filter((r) => prior(r)! <= lower)) : null;
  const sectors = new Map<string, AuctionObservation[]>();
  for (const r of rows) {
    if (!r.sector) continue;
    const group = sectors.get(r.sector) ?? [];
    group.push(r);
    sectors.set(r.sector, group);
  }
  const ranked = [...sectors]
    .map(([sector, members]) => ({ sector, ...describe(members) }))
    .filter((s) => s.observed >= 5 && s.observed * 2 >= s.members)
    .sort((a, b) => b.medianGap! - a.medianGap! || a.sector.localeCompare(b.sector));
  return {
    basis: live ? "live_only" : "stored_only",
    market,
    previousComparable: aligned.length,
    priorTop: winners,
    priorBottom: losers,
    priorCutoffs: separated ? { lower, upper } : null,
    industryProxy: {
      classifiedGroups: sectors.size,
      eligibleGroups: ranked.length,
      extremes: ranked.length <= 6 ? ranked : [...ranked.slice(0, 3), ...ranked.slice(-3)],
    },
    method:
      "Full observed universe BEFORE filters. Prior return top/bottom 20% incl. ties, not limits. Industries: ≥5 gaps and ≥50% coverage, ordered by median gap, not themes. No regime or inflow inference.",
  };
}
export function leadership(rows: Row[]) {
  const aligned = rows.filter(
    (r) => r.history.length === 5 && r.history.every((h) => h.ret !== null),
  );
  if (aligned.length < 3)
    return { eligible: aligned.length, status: "insufficient_history", leaders: [] };
  const counts = Array.from(
    { length: 5 },
    (_, k) => aligned.filter((r) => (r.history[k]?.ret ?? 0) > 0).length,
  );
  const breadth = counts.map((n) => n / aligned.length);
  const burst = breadth.findIndex((x) => x >= 2 / 3);
  const leaders = aligned
    .map((r) => {
      const rs = r.history.map((h) => h.ret ?? 0);
      const first = rs.findIndex((x) => x >= 0.03);
      const sync = rs.filter(
        (x, k) => x > 0 && ((counts[k] ?? 0) - 1) / (aligned.length - 1) >= 0.5,
      ).length;
      return {
        symbol: r.symbol,
        name: r.name,
        firstStrongDay: r.history[first]?.date ?? null,
        leadSessions: first >= 0 && burst >= 0 ? burst - first : null,
        syncUpDays: sync,
        return5: rs.reduce((v, x) => v * (1 + x), 1) - 1,
        gap: r.gap,
        volumeMultiple: r.volumeMultiple,
        floatTurnover: r.floatTurnover,
      };
    })
    .filter(
      (r) => r.syncUpDays >= 2 && r.return5 > 0 && r.leadSessions !== null && r.leadSessions >= 0,
    )
    .sort((a, b) => (b.leadSessions ?? 0) - (a.leadSessions ?? 0) || b.return5 - a.return5);
  return {
    eligible: aligned.length,
    dates: aligned[0]?.history.map((h) => h.date),
    breadth,
    status: leaders.length ? "candidates" : "no_confirmation",
    leaders: leaders.slice(0, 5),
  };
}
export async function fetchOpeningSnapshot(date: string) {
  const client = resolveOverviewDatasourceClient();
  const published = await client.run("quote.all.cn", {}, { timeoutMs: 15000 });
  const book = z.object({ quotes: z.array(z.unknown()) }).parse(published.data);
  const start = Date.parse(`${date}T09:25:00+08:00`);
  const reference = new Map<string, z.infer<typeof quote>>();
  const prior = sessionsThrough(date, 2)[0];
  let fresh = 0;
  for (const raw of book.quotes) {
    const q = quote.safeParse(raw);
    if (!q.success) continue;
    const at = Date.parse(q.data.time);
    if (at >= start && at < start + 300000 && at <= Date.now()) fresh++;
    if (prior && q.data.time.startsWith(`${prior}T15:`)) reference.set(q.data.symbol, q.data);
  }
  // Avoid a second paid call for a current feed. Stale prior-close quotes may
  // supply a labelled scale estimate, never a new price or matched volume.
  if (!book.quotes.length || fresh >= book.quotes.length * 0.9) return book;
  if (Date.now() >= start + 300000) throw Error("Preopen window elapsed");
  const r = await client.run(BROKER_BOOK_ID, { limit: BROKER_BOOK_LIMIT }, { timeoutMs: 20000 });
  const body = z.object({ rows: z.array(z.unknown()), truncated: z.literal(false) }).parse(r.data);
  const broker = brokerOpening(body.rows, date, Date.now());
  return {
    ...broker,
    quotes: broker.quotes.map((q) => {
      const previous = reference.get(q.symbol);
      if (!previous?.floatMarketCap || previous.price !== q.prevClose) return q;
      return {
        ...q,
        floatMarketCap: (previous.floatMarketCap * q.price) / q.prevClose,
        capBasis: "previous_close_scaled",
      };
    }),
  };
}
export function readOpening(
  db: Db,
  date: string,
  now: number,
  focus?: string[],
  historyOnly = false,
) {
  return opening(
    db,
    date,
    now,
    () => (focus ? fetchFocus(date, focus) : fetchOpeningSnapshot(date)),
    focus,
    historyOnly,
  );
}
export function dragonTools(db: Db) {
  let cached: ReturnType<typeof opening> | undefined;
  let key = "";
  function scan(input?: string, focus?: string[], historyOnly = false) {
    const now = Date.now();
    const date = input ?? day(now);
    const id = `${date}:${Math.floor(now / 15000)}:${historyOnly}:${focus?.join(",") ?? "market"}`;
    if (!cached || key !== id) {
      key = id;
      cached = readOpening(db, date, now, focus, historyOnly);
    }
    return cached;
  }
  return [
    attentionTool(db),
    flowTool(),
    limitLadder(db),
    intradayComparison(),
    participationTool(db),
    openingReplay(),
    environmentTool(db),
    relayBacktestTool(db),
    defineTool({
      name: "scan_opening_auction",
      label: "Opening auction scan",
      description:
        "CN 09:25–09:30 Shanghai or stored opening prints. prepare=true builds prior-only strong/weak/flat controls. At auction supply symbols or plan for focused batches (no market fallback). Omit both only for a market-wide scan. Auto sort uses available fields. Fractions; historical volume and gap require >=3 of 5. No PIT or confirmation of intraday demand.",
      parameters: z.object({
        date: dateInput,
        symbols: focusSymbols.optional(),
        prepare: z.boolean().default(false),
        perGroup: z.number().int().min(1).max(40).default(20),
        plan: priorPlan.optional(),
        sort: z.enum(["auto", ...rankings]).default("auto"),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(30).default(10),
      }),
      execute: async ({
        date,
        symbols: requested,
        sort: requestedSort,
        offset,
        limit,
        plan,
        prepare,
        perGroup,
      }) => {
        if (prepare) {
          if (requested || plan) throw Error("Preparation cannot include live inputs");
          const now = Date.now();
          const pool = await prepareFocus(db, date ?? day(now), now, perGroup);
          return result(
            pool ? { ...pool, status: "prior_only" } : { status: "insufficient_prior_data" },
          );
        }
        const symbols = requested ?? plan?.ranges.map((r) => r.symbol);
        const { rows, ...meta } = await scan(date, symbols);
        const matches = rows;
        const metricCoverage = Object.fromEntries(
          rankings.map((k) => [k, matches.filter((r) => r[k] !== null).length]),
        );
        const mostCovered = Math.max(...Object.values(metricCoverage));
        const sort =
          requestedSort === "auto"
            ? rankings.find((k) => metricCoverage[k] === mostCovered)!
            : requestedSort;
        const pool = symbols ? [...matches] : matches.filter((r) => r[sort] !== null);
        pool.sort(
          (a, b) =>
            (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity) ||
            (b.volume ?? 0) - (a.volume ?? 0) ||
            a.symbol.localeCompare(b.symbol),
        );
        const page = pool.slice(offset, offset + limit);
        return result(
          {
            ...meta,
            landscape: symbols ? null : auctionLandscape(rows),
            focusSummary: symbols ? auctionLandscape(rows)?.market : null,
            requestedSort,
            expectation: plan ? comparePlan(meta.date, plan, matches) : { status: "no_prior_plan" },
            sort,
            metricCoverage,
            matched: matches.length,
            missing: symbols?.filter(
              (symbol) => !matches.some((r) => r.symbol === symbol && r.volume !== null),
            ),
            excludedMissing: matches.length - pool.length,
            rankable: pool.filter((r) => r[sort] !== null).length,
            offset,
            next: offset + limit < pool.length ? offset + limit : null,
            rows: page,
          },
          page.length
            ? evidenceTable(
                symbols ? "scan_opening_auction · CN · focus" : "scan_opening_auction · CN",
                meta.date,
                meta.date,
                matches.length,
                pool.length,
                [
                  { label: "symbol", format: "symbol" },
                  { label: "name", format: "text" },
                  { label: "gap", format: "percent" },
                  { label: "gapVsMedian", format: "points" },
                  { label: "volumeMultiple", format: "multiple" },
                  { label: "floatTurnover", format: "percent" },
                  { label: "totalTurnover", format: "percent" },
                  { label: "amountCny", format: "number" },
                  { label: "priorDayVolumeShare", format: "percent" },
                ],
                page.map((r) => [
                  r.symbol,
                  r.name,
                  r.gap,
                  r.gapVsMedian,
                  r.volumeMultiple,
                  r.floatTurnover,
                  r.totalTurnover,
                  r.amountCny,
                  r.priorDayVolumeShare,
                ]),
              )
            : undefined,
        );
      },
    }),
    defineTool({
      name: "find_theme_leaders",
      label: "Theme leadership",
      description:
        "Pass documented theme members (symbols, theme, evidence) to compare activity shares, absolute growth and price over the prior 5 sessions, or omit to scan industry proxies. Leadership uses synchrony and first strong day; rotation is independent and cannot prove money transfers.",
      parameters: z.object({
        date: dateInput,
        basket: basketInput
          .refine((b) => new Set(b.symbols).size === b.symbols.length, "Distinct symbols required")
          .optional(),
      }),
      execute: async ({ date, basket }) => {
        const { rows, status: auctionStatus, ...meta } = await scan(date, basket?.symbols, true);
        const groups = new Map<string, Row[]>();
        for (const r of rows) {
          const name = basket
            ? basket.symbols.includes(r.symbol)
              ? basket.theme
              : null
            : r.sector;
          if (!name) continue;
          const members = groups.get(name) ?? [];
          members.push(r);
          groups.set(name, members);
        }
        const assessed = Array.from(groups, ([name, members]) => ({
          name,
          members: members.length,
          ...leadership(members),
        }));
        const eligible = assessed.filter((g) => g.eligible >= 3).length;
        const ranked = assessed
          .filter((g) => basket || g.leaders.length)
          .sort((a, b) => (b.leaders[0]?.return5 ?? 0) - (a.leaders[0]?.return5 ?? 0));
        const shown = ranked.slice(0, 8);
        const leaders = shown.flatMap((g) => g.leaders.map((r) => ({ ...r, group: g.name })));
        const dates = shown[0]?.dates;
        const rotation = basket
          ? themeRotation(groups.get(basket.theme) ?? [], basket.symbols.length)
          : undefined;
        const leaderReport =
          leaders.length && dates
            ? evidenceTable(
                `find_theme_leaders · ${basket ? "basket" : "industry"}`,
                dates[0]!,
                dates.at(-1)!,
                leaders.length,
                leaders.length,
                [
                  { label: "symbol", format: "symbol" },
                  { label: "name", format: "text" },
                  { label: "group", format: "text" },
                  { label: "firstStrongDay", format: "text" },
                  { label: "leadSessions", format: "number" },
                  { label: "syncUpDays", format: "number" },
                  { label: "return5", format: "percent" },
                ],
                leaders
                  .slice(0, 30)
                  .map((r) => [
                    r.symbol,
                    r.name,
                    r.group,
                    r.firstStrongDay,
                    r.leadSessions,
                    r.syncUpDays,
                    r.return5,
                  ]),
              )
            : undefined;
        return result(
          {
            ...meta,
            auctionStatus,
            status: !rows.length
              ? auctionStatus
              : !groups.size
                ? "no_members"
                : !eligible
                  ? "insufficient_history"
                  : leaders.length
                    ? "candidates"
                    : "no_confirmation",
            kind: basket ? "supplied_basket" : "industry_proxy",
            classified: assessed.reduce((sum, g) => sum + g.members, 0),
            eligibleGroups: eligible,
            evidence: basket?.evidence,
            missing: basket?.symbols.filter((s) => !rows.some((r) => r.symbol === s)),
            examined: groups.size,
            rotation: rotation && {
              ...rotation,
              rows:
                rotation.rows.length > 10
                  ? [...rotation.rows.slice(0, 5), ...rotation.rows.slice(-5)]
                  : rotation.rows,
            },
            groups: shown,
          },
          rotation ? rotationReport(rotation, leaderReport) : leaderReport,
        );
      },
    }),
  ];
}
