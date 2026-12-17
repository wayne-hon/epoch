import { BIYING_BATCH_QUOTE_MAX_SYMBOLS as batchSize, stopFeed } from "@epoch/datasource";
import type { Db } from "@epoch/db";
import { relayGroups, relayMinCoverage } from "@epoch/quant";
import { z } from "zod";
import { resolveOverviewDatasourceClient } from "../services/market";
import { inspectCandidates } from "./focus-selection";
import { selectSample } from "./prior-sample";
import { cnSymbol, feedIssue, median, sessionsThrough } from "./short-term";

export const focusPrint = z
  .object({
    symbol: cnSymbol,
    price: z.number().positive(),
    open: z.number(),
    high: z.number(),
    low: z.number(),
    prevClose: z.number().positive(),
    volume: z.number().int().positive(),
    amount: z.number().positive(),
    time: z.iso.datetime({ offset: true }),
  })
  .refine(
    (q) =>
      [q.open, q.high, q.low].every((p) => p === q.price) &&
      Math.abs(q.price * q.volume - q.amount) <= Math.max(101, q.amount * 0.001),
  );
export const batchSource = "quote.batch.cn";
export const focusSymbols = z
  .array(cnSymbol)
  .min(1)
  .max(120)
  .refine((s) => new Set(s).size === s.length, "Distinct symbols required");
export const focusMember = z.object({
  symbol: cnSymbol,
  group: z.enum(["strong", "weak", "flat", "theme"]),
});
export type FocusMember = z.infer<typeof focusMember>;

// The initial screen reads the two previous sessions. A missing comparison group cannot be replaced with a winner today.
export async function prepareFocus(db: Db, date: string, now: number, perGroup = 20) {
  const days = sessionsThrough(date, 3);
  if (days.length !== 3 || days[2] !== date || now < Date.parse(`${days[1]}T15:00:00+08:00`))
    return null;
  const cutoff = Math.min(now, Date.parse(`${date}T09:15:00+08:00`) - 1);
  const sample = await selectSample(db, days, cutoff, perGroup * 2);
  if (
    !("paired" in sample) ||
    !sample.universe ||
    sample.paired < sample.universe * relayMinCoverage ||
    !relayGroups.every((group) => sample.stocks.some((stock) => stock.group === group))
  )
    return null;
  const chosen = await inspectCandidates(db, days[1]!, cutoff, sample.stocks, perGroup);
  return {
    date,
    previousSession: days[1],
    asOf: new Date(cutoff).toISOString(),
    paired: sample.paired,
    universe: sample.universe,
    members: sample.stocks
      .filter((s) => chosen.has(s.symbol))
      .map(({ symbol, group, name, priorReturn }) => ({
        signal: chosen.get(symbol)!,
        ...focusMember.parse({ symbol, group }),
        name,
        priorReturn,
      })),
  };
}
export function preparationPrompt(pool: NonNullable<Awaited<ReturnType<typeof prepareFocus>>>) {
  const percent = (x: number | null) => (x === null ? "—" : (100 * x).toFixed(2));
  const lines = pool.members.map(({ symbol, name, group, priorReturn, signal: s }) =>
    [
      group,
      symbol,
      name,
      percent(priorReturn),
      s.role,
      s.sector ?? "—",
      percent(s.response),
      percent(s.trend),
      percent(s.drawdown),
      s.volume?.toFixed(2) ?? "—",
      percent(s.relative),
      s.peers,
    ].join(" "),
  );
  return `${pool.date} 短线擒龙 · 盘前研究｜仅用 ${pool.asOf} 前证据。昨日 ${pool.previousSession} 可比日线 ${pool.paired}/${pool.universe}。按昨日涨跌分强(≥5%)、弱(≤−5%)、平(|涨跌|<2%)，先取活跃样本，再补分歧与反例。角色是昨日量价线索，不是已确认题材或推荐。同行指初筛候选内同业（除自身至少3只）。\n组 代码 名称 昨涨% 角色 行业 昨开收% 五日% 距六日最高收盘% 昨量倍数 较同行差百分点 同行数\n${lines.join("\n")}\n先比较交接中昨日假设和真实反馈，再复盘兑现压力、分歧与替代解释。选出最能区分判断的核心、对手和反例，逐一给出证据、观察时点及撤销条件；未核实的隔夜消息留空。给出竞价和盘中各自可证伪的相对预期、对照与撤销条件。保留三组。若有已核实的题材核心、对手或反例，可在回答最后一行以“追加：”加逗号分隔的六位代码.交易所增补，最多60个；没有就不写。不要调用当日行情或写用户账本。`;
}
export function extendFocus(base: FocusMember[], answer: string) {
  const tail = answer
    .trim()
    .split("\n")
    .at(-1)
    ?.match(/^追加[:：]\s*(.+)$/)?.[1];
  if (!tail) return base;
  const additions = z
    .array(cnSymbol)
    .max(60)
    .safeParse(tail.split(/[,，、\s]+/));
  if (!additions.success) return null;
  const extra = [...new Set(additions.data)].filter((s) => !base.some((b) => b.symbol === s));
  return [...base, ...extra.map((symbol) => ({ symbol, group: "theme" as const }))];
}

// Small, bounded batches; never substitute a whole-market request or fan out to individual quotes.
export async function fetchFocus(date: string, symbols: string[], clock = Date.now) {
  if (!symbols.length) throw Error("No symbols");
  focusSymbols.parse(symbols);
  const client = resolveOverviewDatasourceClient();
  const start = Date.parse(`${date}T09:25:00+08:00`),
    end = start + 300000;
  const quotes = new Map<string, z.infer<typeof focusPrint>>();
  let failure: ReturnType<typeof feedIssue> | undefined,
    attempted = 0,
    blocked = false;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const now = clock();
    if (now < start || now >= end) break;
    try {
      attempted++;
      const result = await client.run(
        batchSource,
        { symbols: batch },
        { timeoutMs: Math.min(4000, end - now) },
      );
      const received = clock();
      if (received >= end) break;
      for (const item of z.object({ quotes: z.array(z.unknown()) }).parse(result.data).quotes) {
        const parsed = focusPrint.safeParse(item);
        if (!parsed.success || !batch.includes(parsed.data.symbol)) continue;
        const q = parsed.data,
          ts = Date.parse(q.time);
        if (!(ts >= start && ts < start + 60000 && ts <= received)) continue;
        const previous = quotes.get(q.symbol);
        if (!previous || Date.parse(previous.time) < ts) quotes.set(q.symbol, q);
      }
    } catch (error) {
      failure = feedIssue(error);
      if (stopFeed(error)) {
        blocked = true;
        break;
      }
    }
  }
  return {
    source: batchSource,
    quotes: [...quotes.values()],
    attempted,
    failure,
    receivedAt: clock(),
    blocked,
  };
}

type Observation = {
  symbol: string;
  gap: number | null;
  price: number | null;
  amountCny: number | null;
  priorDayVolumeShare: number | null;
};
export function focusEvidence(members: FocusMember[], rows: Observation[]) {
  const byCode = new Map(rows.map((r) => [r.symbol, r]));
  const table = members.map(({ symbol, group }) => {
    const row = byCode.get(symbol);
    return {
      symbol,
      group,
      gap: row?.gap ?? null,
      price: row?.price ?? null,
      amountCny: row?.amountCny ?? null,
      priorDayVolumeShare: row?.priorDayVolumeShare ?? null,
    };
  });
  const groups = [...new Set(members.map((m) => m.group))].map((group) => {
    const all = table.filter((m) => m.group === group),
      gaps = all.flatMap((r) => r.gap ?? []);
    return {
      group,
      total: all.length,
      observed: gaps.length,
      medianGap: median(gaps),
      up: gaps.filter((x) => x > 0).length,
    };
  });
  return { groups, table };
}
export const verificationPrefix = (date: string) => `${date} 预案池竞价核验`;
export function verificationPrompt(
  date: string,
  observed: number,
  evidence: ReturnType<typeof focusEvidence>,
) {
  return `${verificationPrefix(date)}｜09:25 撮合，实时覆盖 ${observed}%。只核对本会话原案；以下是已采集的池内证据，不重复取数，不外推全市场。缺数留空，摘出反例和仍需观察的承接条件。先报证伪、保留或未知，再给下一观察点。汇总中位数为小数，逐只表中单位为%。\n${JSON.stringify(evidence.groups)}\n组 代码 竞价价 跳空% 竞价万元 竞价量/昨量%（—为缺失）\n${evidence.table.map((r) => [r.group, r.symbol, r.price ?? "—", r.gap === null ? "—" : (100 * r.gap).toFixed(2), r.amountCny === null ? "—" : (r.amountCny / 10000).toFixed(1), r.priorDayVolumeShare === null ? "—" : (r.priorDayVolumeShare * 100).toFixed(2)].join(" ")).join("\n")}`;
}
