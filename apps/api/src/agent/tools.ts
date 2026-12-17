import type { JsonValue } from "@epoch/agent";
import { defineTool } from "@epoch/agent";
import type { IndicatorPoint, InstrumentSummary, Interval } from "@epoch/core";
import { appendAudit, type Db, getFeaturedWatchlist } from "@epoch/db";
import { z } from "zod";
import { getEnv } from "../env";
import type { TtlCache } from "../lib/cache";
import { HttpError } from "../lib/errors";
import { executeBacktest } from "../services/backtest";
import { buildIndicatorSeries } from "../services/indicators";
import {
  getCandleSeries,
  getInstrumentDetail,
  getOverview,
  getSummaries,
} from "../services/market";
import { registerValidationEvidence } from "../services/registry";
import { validateExperiment } from "../services/research";
import { executeValidation } from "../services/validation";
import { discoveryTool } from "./discovery";
import { dragonTools } from "./dragon";
import { filters, screen } from "./screen";

const intervalSchema = z.enum(["1h", "1d", "1w", "1M"]).describe("Candle interval");
const marketSchema = z
  .enum(["cn", "us", "hk", "crypto"])
  .default("cn")
  .describe('Market module id: "cn" (A-shares, default), "us", "hk" or "crypto"');

export function createEpochTools(deps: { db: Db; cache: TtlCache }) {
  const { db, cache } = deps;
  const screener = defineTool({
    name: "screen_market",
    label: "Market screen",
    description:
      "Rank non-index instruments by change or volume on the latest available local quote day, using stored summaries. Optional sector, minVolume and change bounds (fractions). Report date, coverage, filters and missing data; never imply live coverage.",
    parameters: filters,
    execute: async (query) => screen(await getSummaries(db, cache, query.market), query),
  });

  const marketOverview = defineTool({
    name: "get_market_overview",
    label: "Market overview",
    description:
      "Indices, market breadth and top gainers/losers for one market. Defaults to China A-shares; pass market='us'/'hk'/'crypto' for other modules.",
    parameters: z.object({ market: marketSchema }),
    execute: async ({ market }) => {
      const overview = await getOverview(db, cache, market);
      const payload = {
        market: overview.market,
        asOf: overview.asOf,
        session: { status: overview.session.status, label: overview.session.label },
        indices: overview.indices.map((instrument) => ({
          symbol: instrument.symbol,
          name: instrument.name,
          price: instrument.quote.price,
          changePercent: instrument.quote.changePercent,
        })),
        breadth: overview.breadth,
        movers: {
          gainers: overview.movers.gainers.slice(0, 5).map((instrument) => ({
            symbol: instrument.symbol,
            name: instrument.name,
            changePercent: instrument.quote.changePercent,
          })),
          losers: overview.movers.losers.slice(0, 5).map((instrument) => ({
            symbol: instrument.symbol,
            name: instrument.name,
            changePercent: instrument.quote.changePercent,
          })),
        },
        trackedInstruments: overview.totals.trackedInstruments,
      };
      return { content: JSON.stringify(payload), details: payload as unknown as JsonValue };
    },
  });

  const searchInstruments = defineTool({
    name: "search_instruments",
    label: "Search instruments",
    description:
      "Find instruments by symbol, company name or sector across all markets. A-share symbols look like 600519.SH / 000001.SZ.",
    parameters: z.object({
      query: z.string().trim().min(1).max(120).describe("Symbol, company name or sector fragment"),
      market: z
        .enum(["cn", "us", "hk", "crypto"])
        .optional()
        .describe("Optional market filter: cn, us, hk or crypto"),
      limit: z.number().int().min(1).max(20).default(8),
    }),
    execute: async ({ query, market, limit }) => {
      const needle = query.trim().toLowerCase();
      const summaries = await getSummaries(db, cache, market);
      const matches = summaries
        .filter(
          (instrument) =>
            instrument.symbol.toLowerCase().includes(needle) ||
            instrument.name.toLowerCase().includes(needle) ||
            (instrument.sector ?? "").toLowerCase().includes(needle),
        )
        .slice(0, limit);
      const payload = {
        query,
        market: market ?? null,
        results: matches.map((instrument) => ({
          symbol: instrument.symbol,
          name: instrument.name,
          market: instrument.market,
          exchange: instrument.exchange,
          sector: instrument.sector,
          price: instrument.quote.price,
          changePercent: instrument.quote.changePercent,
        })),
      };
      return { content: JSON.stringify(payload), details: payload as unknown as JsonValue };
    },
  });

  const getInstrument = defineTool({
    name: "get_instrument",
    label: "Instrument quote",
    description:
      "Latest quote, 52-week range, volatility and profile for one ticker. Use 600519.SH for A-shares.",
    parameters: z.object({
      symbol: z.string().min(1).describe("Ticker symbol, e.g. 600519.SH, 000001.SZ or AAPL"),
    }),
    execute: async ({ symbol }) => {
      const detail = await getInstrumentDetail(db, cache, symbol.trim().toUpperCase());
      const payload = {
        symbol: detail.symbol,
        name: detail.name,
        market: detail.market,
        exchange: detail.exchange,
        board: detail.board,
        currency: detail.currency,
        lotSize: detail.lotSize,
        priceLimitPct: detail.priceLimitPct,
        price: detail.quote.price,
        asOf: detail.quote.updatedAt,
        change: detail.quote.change,
        changePercent: detail.quote.changePercent,
        dayRange: [detail.stats.low, detail.stats.high],
        fiftyTwoWeekRange: [detail.stats.fiftyTwoWeekLow, detail.stats.fiftyTwoWeekHigh],
        volume: detail.quote.volume,
        averageVolume30d: detail.stats.averageVolume30d,
        marketCap: detail.stats.marketCap,
        volatility30d: detail.stats.volatility30d,
        changeYtd: detail.stats.changeYtd,
        sector: detail.sector,
      };
      return { content: JSON.stringify(payload), details: payload as unknown as JsonValue };
    },
  });

  const getCandles = defineTool({
    name: "get_candles",
    label: "Candle series",
    description:
      "Recent OHLCV history and summary statistics for a ticker. Use to inspect price action or trend over a window.",
    parameters: z.object({
      symbol: z.string().min(1),
      interval: intervalSchema.default("1d"),
      limit: z.number().int().min(10).max(260).default(60),
    }),
    execute: async ({ symbol, interval, limit }) => {
      const candles = await getCandleSeries(
        db,
        symbol.trim().toUpperCase(),
        interval as Interval,
        limit,
      );
      const last = candles.at(-1);
      const first = candles[0];
      if (!last || !first) {
        return { content: JSON.stringify({ error: `No candles for ${symbol}` }), isError: true };
      }
      const payload = {
        symbol: symbol.trim().toUpperCase(),
        interval,
        bars: candles.length,
        from: first.time,
        to: last.time,
        last: last.close,
        changePercent: first.close > 0 ? last.close / first.close - 1 : null,
        high: Math.max(...candles.map((candle) => candle.high)),
        low: Math.min(...candles.map((candle) => candle.low)),
        recent: candles.slice(-20).map((candle) => ({
          time: candle.time,
          open: candle.open,
          high: candle.high,
          low: candle.low,
          volume: candle.volume,
          close: candle.close,
        })),
      };
      return {
        content: JSON.stringify(payload),
        details: {
          ...payload,
          report: {
            version: 1,
            source: `${payload.symbol} · ${interval} · get_candles`,
            from: first.time,
            to: last.time,
            blocks: [
              {
                kind: "candles",
                interval,
                bars: candles.map(({ time, open, high, low, close, volume }) => ({
                  time,
                  open,
                  high,
                  low,
                  close,
                  volume,
                })),
              },
            ],
          },
        } as unknown as JsonValue,
      };
    },
  });

  const getIndicators = defineTool({
    name: "get_indicators",
    label: "Technical indicators",
    description:
      "Latest SMA20/50/200, RSI14 and MACD values for a ticker, with a simple trend classification.",
    parameters: z.object({
      symbol: z.string().min(1),
      interval: intervalSchema.default("1d"),
    }),
    execute: async ({ symbol, interval }) => {
      const normalized = symbol.trim().toUpperCase();
      const candles = await getCandleSeries(db, normalized, interval as Interval, 300);
      if (candles.length < 30) {
        return {
          content: JSON.stringify({ error: `Not enough history for ${normalized}` }),
          isError: true,
        };
      }
      const series = buildIndicatorSeries(candles, normalized, interval as Interval);
      const close = candles.at(-1)?.close ?? 0;
      const sma20 = lastValue(series.overlays.sma20);
      const sma50 = lastValue(series.overlays.sma50);
      const sma200 = lastValue(series.overlays.sma200);
      const rsi14 = lastValue(series.oscillators.rsi14);
      const macd = lastValue(series.macd.macd);
      const signal = lastValue(series.macd.signal);
      const histogram = lastValue(series.macd.histogram);

      let trend: "up" | "down" | "sideways" = "sideways";
      if (sma20 != null && sma50 != null) {
        if (close > sma20 && sma20 > sma50) trend = "up";
        else if (close < sma20 && sma20 < sma50) trend = "down";
      }

      const payload = {
        symbol: normalized,
        interval,
        asOf: candles.at(-1)?.time,
        close,
        sma20,
        sma50,
        sma200,
        rsi14,
        macd: { macd, signal, histogram },
        trend: sma50 == null ? null : trend,
      };
      return {
        content: JSON.stringify(payload),
        details: {
          ...payload,
          report: {
            version: 1,
            source: `${normalized} · ${interval} · get_indicators`,
            from: candles[0]?.time,
            to: payload.asOf,
            blocks: [
              {
                kind: "table",
                columns: ["SMA20", "SMA50", "SMA200", "RSI14", "MACD", "Signal", "Histogram"].map(
                  (label) => ({ label, format: "number" }),
                ),
                rows: [[sma20, sma50, sma200, rsi14, macd, signal, histogram]],
                total: 1,
                eligible: 1,
                matched: 1,
              },
            ],
          },
        } as unknown as JsonValue,
      };
    },
  });

  const runBacktest = defineTool({
    name: "run_backtest",
    label: "Run backtest",
    description:
      "Run a long-only SMA crossover backtest on daily bars. Returns net-of-fee metrics and the final equity.",
    parameters: z.object({
      symbol: z.string().min(1),
      fast: z.number().int().min(2).max(200).default(20),
      slow: z.number().int().min(3).max(400).default(50),
      initialCapital: z.number().positive().max(100_000_000).default(1_000_000),
      feeBps: z.number().min(0).max(100).default(5),
    }),
    execute: async ({ symbol, fast, slow, initialCapital, feeBps }) => {
      if (fast >= slow)
        return { content: "Invalid periods: fast must be less than slow", isError: true };
      const result = await executeBacktest(db, {
        symbol: symbol.trim().toUpperCase(),
        interval: "1d",
        strategy: { type: "sma_cross", fast, slow },
        initialCapital,
        feeBps,
        slippageBps: 2,
      });
      const payload = {
        symbol: result.symbol,
        strategy: `${result.strategy.fast}/${result.strategy.slow} SMA crossover`,
        period: result.period,
        metrics: result.metrics,
        finalEquity: result.equityCurve.at(-1)?.equity ?? initialCapital,
        benchmarkFinal: result.equityCurve.at(-1)?.benchmark ?? initialCapital,
      };
      const curve = result.equityCurve;
      const count = Math.min(300, curve.length);
      const samples =
        count < 2
          ? []
          : Array.from(
              { length: count },
              (_, i) => curve[Math.round((i * (curve.length - 1)) / (count - 1))]!,
            );
      const report = {
        version: 1,
        source: `${result.symbol} · run_backtest · ${payload.strategy}`,
        from: curve[0]?.time ?? "",
        to: curve.at(-1)?.time ?? "",
        blocks: samples.length
          ? (["equity", "benchmark"] as const).map((label) => ({
              kind: "series",
              label,
              values: samples.map((point) => point[label]),
            }))
          : [],
      };
      return {
        content: JSON.stringify(payload),
        details: { ...payload, report } as unknown as JsonValue,
      };
    },
  });

  const getWatchlist = defineTool({
    name: "get_watchlist",
    label: "Featured watchlist",
    description:
      "The featured watchlist with current quotes for one market. Defaults to China A-shares.",
    parameters: z.object({ market: marketSchema }),
    execute: async ({ market }) => {
      const watchlist = await getFeaturedWatchlist(db, market);
      const summaries = await getSummaries(db, cache, market);
      const bySymbol = new Map(summaries.map((summary) => [summary.symbol, summary]));
      const payload = {
        market,
        name: watchlist?.name ?? "Featured",
        symbols: (watchlist?.symbols ?? [])
          .map((symbol) => bySymbol.get(symbol))
          .filter((summary): summary is InstrumentSummary => summary != null)
          .map((summary) => ({
            symbol: summary.symbol,
            name: summary.name,
            price: summary.quote.price,
            changePercent: summary.quote.changePercent,
          })),
      };
      return { content: JSON.stringify(payload), details: payload as unknown as JsonValue };
    },
  });

  const runValidation = defineTool({
    name: "run_validation",
    label: "Walk-forward validation",
    description:
      "Run the Epoch validation engine: walk-forward folds with purging, deflated Sharpe, probability of backtest overfitting and A-share trading frictions. This is a validation engine — use it to test whether a strategy is robust, not to predict price direction. Needs at least 260 daily bars for the symbol. This is the only tool that can persist research evidence: when `experimentId` is supplied, the run is registered as the next trial of that existing experiment (tagged as agent-produced and audited) and its inputs are recorded as a reproducible registry entry (content address = config hash + data cut-off + seed), exactly like the HTTP validate route; hypotheses and experiments themselves can only be created by humans over HTTP.",
    parameters: z.object({
      symbol: z.string().min(1).describe("Ticker symbol, e.g. 600519.SH, 000001.SZ or AAPL"),
      fastPeriods: z
        .array(z.number().int().min(2).max(200))
        .min(1)
        .max(8)
        .default([10, 20, 30])
        .describe("Fast SMA periods to sweep"),
      slowPeriods: z
        .array(z.number().int().min(3).max(400))
        .min(1)
        .max(8)
        .default([30, 50, 60])
        .describe("Slow SMA periods to sweep; each must exceed a fast period"),
      folds: z.number().int().min(3).max(10).default(6).describe("Walk-forward fold count"),
      capital: z.number().positive().max(1_000_000_000).default(1_000_000),
      calibrate: z
        .boolean()
        .default(true)
        .describe("Run the zero-alpha surrogate calibration for manufacturing checks"),
      experimentId: z
        .uuid()
        .optional()
        .describe(
          "Existing experiment to register this run against. When omitted the run is stateless (nothing but the audit entry is written).",
        ),
    }),
    execute: async (
      { symbol, fastPeriods, slowPeriods, folds, capital, calibrate, experimentId },
      context,
    ) => {
      const normalized = symbol.trim().toUpperCase();
      // The tool runs inside a session, so the audit row names the exact agent
      // session that consumed the degree of freedom.
      const actorId = `agent:${context.sessionId}`;
      try {
        const request = {
          symbol: normalized,
          fastPeriods,
          slowPeriods,
          folds,
          capital,
          calibrate,
        };
        // Only the experiment path persists a trial; the stateless path is the
        // public-demo behaviour and stays read-only apart from its audit row.
        const { report, trial } = experimentId
          ? await validateExperiment(db, experimentId, request, { source: "agent" })
          : { report: await executeValidation(db, request), trial: null };

        /**
         * Content-addressed evidence, not just a trial: a run started by the
         * agent registers the same registry entry the HTTP validate route would
         * for identical inputs (`services/registry.ts` is the one implementation
         * both surfaces call). Only runs bound to an experiment have an entry —
         * the stateless path has no experiment to register against.
         *
         * The trial is already persisted, so a registration failure must not
         * turn a successful validation into a tool error (the model would retry
         * and double-count a degree of freedom). Degrade to `registry: null`;
         * the trial's `trial:<id>` run id makes the entry recoverable later.
         */
        let registry: { id: string; created: boolean } | null = null;
        if (experimentId && trial) {
          try {
            const evidence = await registerValidationEvidence(db, {
              experimentId,
              trial,
              report,
              overrides: request,
              codeVersion: getEnv().codeVersion,
            });
            registry = { id: evidence.entry.id, created: evidence.created };
          } catch {
            registry = null;
          }
        }

        /**
         * The trial is already persisted, so an audit/bookkeeping failure must
         * not turn a successful validation into a tool error: the model would
         * retry and double-count a trial. Degrade to `auditRecorded: false` and
         * keep the result — the same trade-off the HTTP validate route makes.
         */
        let auditRecorded = true;
        try {
          await appendAudit(db, {
            actorId,
            action: "agent.validation",
            entity: trial ? "trial" : "agent_session",
            entityId: trial?.id ?? context.sessionId,
            payload: {
              source: "agent",
              codeVersion: getEnv().codeVersion,
              symbol: normalized,
              experimentId: experimentId ?? null,
              trialId: trial?.id ?? null,
              trialSeq: trial?.seq ?? null,
              // The content address of this run when it is bound to an
              // experiment; null for stateless runs (nothing registered).
              registryId: registry?.id ?? null,
              registryCreated: registry?.created ?? null,
              window: report.window,
              dataQuality: report.dataQuality,
              sharpe: report.selected.sharpe,
              dsr: report.statistics.dsr,
              pbo: report.statistics.pbo,
              trials: report.statistics.trials,
            },
          });
        } catch {
          auditRecorded = false;
        }

        const payload = {
          symbol: normalized,
          // The trial proves the agent wrote evidence; the stateless report
          // simply has no trial.
          source: "agent",
          auditRecorded,
          experimentId: experimentId ?? null,
          trial: trial
            ? { id: trial.id, seq: trial.seq, source: trial.params.source ?? "agent" }
            : null,
          // The reproducibility registry entry for this run, when registered.
          registry,
          window: report.window,
          dataQuality: report.dataQuality,
          folds: report.folds,
          selected: {
            variable: report.selected.variable,
            bars: report.selected.bars,
            sharpe: report.selected.sharpe,
            annualReturn: report.selected.annualReturn,
            totalReturn: report.selected.totalReturn,
            maxDrawdown: report.selected.maxDrawdown,
            volatility: report.selected.vol,
            turnover: report.selected.turnover,
            blockedBuys: report.selected.blockedBuys,
            blockedSells: report.selected.blockedSells,
          },
          variants: report.variants,
          statistics: report.statistics,
          manufacturing: report.manufacturing,
          score: report.score,
          costSensitivity: report.costSensitivity,
          fragility: report.fragility,
          kEffective: report.kEffective,
          gates: report.gates,
          notes: report.notes,
        };
        return { content: JSON.stringify(payload), details: payload as unknown as JsonValue };
      } catch (error) {
        if (error instanceof HttpError) {
          // A failed attempt is still an agent action: audit it, then report it
          // to the model as a tool error instead of crashing the run. Audit is
          // best-effort here too — the tool error is the primary signal.
          try {
            await appendAudit(db, {
              actorId,
              action: "agent.validation",
              entity: "agent_session",
              entityId: context.sessionId,
              payload: {
                source: "agent",
                status: "failed",
                codeVersion: getEnv().codeVersion,
                symbol: normalized,
                experimentId: experimentId ?? null,
                error: { code: error.code, message: error.message },
              },
            });
          } catch {
            // Swallowed deliberately: the validation error is what the model
            // needs to see; a failed audit must not replace it with a 500.
          }
          const payload = { symbol: normalized, error: error.message, code: error.code };
          return {
            content: JSON.stringify(payload),
            details: payload as unknown as JsonValue,
            isError: true,
          };
        }
        throw error;
      }
    },
  });

  return [
    discoveryTool(db, cache),
    ...dragonTools(db),
    screener,
    marketOverview,
    searchInstruments,
    getInstrument,
    getCandles,
    getIndicators,
    runBacktest,
    runValidation,
    getWatchlist,
  ].map((tool) => ({ ...tool, ...TOOL_ZH[tool.name] }));
}

/** Chinese labels/descriptions for the tool manager (UI only, model still sees English). */
const TOOL_ZH: Record<string, { labelZh: string; descriptionZh: string }> = {
  review_market_regime: {
    labelZh: "短线市场环境对照",
    descriptionZh:
      "对照相邻两个等长窗口的昨日强、弱、平三组。分别检查隔夜溢价、开盘后表现、红盘回吐和重挫占比。只读本地日线，非交易收益。",
  },
  replay_opening_pressure: {
    labelZh: "开盘承接逐笔回放",
    descriptionZh:
      "复核撮合后两段主动差与价格响应。默认每段 5 分钟，主动差绝对值至少 10% 才计算有向响应。限 1–3 只，每只最多一次付费逐笔请求。",
  },
  backtest_relay: {
    labelZh: "短线接力与反转回测",
    descriptionZh:
      "按昨日活跃度分强、弱、平三组，模拟次日开盘买入与隔日或更晚退出。比较留出期、交易受阻、回撤和滑点压力。仅本地日线，不验证真实竞价或资金身份。",
  },
  review_participation: {
    labelZh: "接力与修复复盘",
    descriptionZh:
      "用已完成的五分钟线核对固定样本的隔夜溢价、开盘后表现、修复和新增受损。可指定名单或按昨日表现分组。",
  },
  compare_attention_cohort: {
    labelZh: "注意力扩散与规模对照",
    descriptionZh:
      "剔除触发股，复核名称、谐音或有出处的地域与叙事组；比较同板同量级对照、规模两端与次日反馈。",
  },
  inspect_active_flow: {
    labelZh: "主动成交与大单压力",
    descriptionZh:
      "按日拆解主动买卖差额、大单和特大单方向及占比，检查断档与分档合计；不把订单规模等同资金身份。",
  },
  review_limit_ladder: {
    labelZh: "连板梯队与隔日反馈",
    descriptionZh:
      "复核最近三个已收盘交易日的涨停梯队、炸板、前日全组反馈、放量和两步穿越。可限定有出处的题材成分。",
  },
  compare_intraday_event: {
    labelZh: "分时事件对照",
    descriptionZh: "选取今日 2–5 只股票，对齐同一事件前后的分钟涨跌，检验同向、竞争或分离假设。",
  },
  scan_opening_auction: {
    labelZh: "预案池与开盘竞价",
    descriptionZh: "盘前生成对照组，指定最多 120 只分批核验；不指定时可扫描全市场。",
  },
  find_theme_leaders: {
    labelZh: "题材联动与领涨",
    descriptionZh: "比较指定成分的同步上涨、启动先后与活跃度份额变化。无指定成分时仅作行业初筛。",
  },
  discover_market: {
    labelZh: "量价与行业研究",
    descriptionZh: "按同一组日线比较量能、趋势、回撤与行业宽度，排除缺失或错位的样本。",
  },
  screen_market: {
    labelZh: "市场筛选",
    descriptionZh: "按行情日期、行业、涨跌幅与成交量筛选，列出覆盖范围与候选标的。",
  },
  get_market_overview: {
    labelZh: "市场概览",
    descriptionZh: "指数、市场宽度与涨跌幅榜（单一市场，默认 A股；可传 us/hk/crypto）。",
  },
  search_instruments: {
    labelZh: "搜索标的",
    descriptionZh: "按代码、名称或板块在全部市场检索标的。",
  },
  get_instrument: {
    labelZh: "标的行情",
    descriptionZh: "最新报价、52 周区间、波动率与简介。",
  },
  get_candles: {
    labelZh: "K 线数据",
    descriptionZh: "历史 OHLCV 与统计，用于价格行为与趋势分析。",
  },
  get_indicators: {
    labelZh: "技术指标",
    descriptionZh: "SMA20/50/200、RSI14 与 MACD，附简单趋势判断。",
  },
  run_backtest: {
    labelZh: "单股均线回测",
    descriptionZh: "日线 SMA 交叉策略回测，返回净收益、回撤与最终权益。",
  },
  run_validation: {
    labelZh: "滚动验证",
    descriptionZh: "walk-forward 验证，降低过拟合与样本外风险。",
  },
  get_watchlist: {
    labelZh: "精选自选",
    descriptionZh: "单一市场的精选自选与实时报价。",
  },
};

function lastValue(points: IndicatorPoint[]): number | null {
  return points.at(-1)?.value ?? null;
}
